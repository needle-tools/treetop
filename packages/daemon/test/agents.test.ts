/**
 * Tests for the agent scanners. We build small fixture filesystems in temp
 * directories and call the scanners with explicit roots so we don't touch
 * the real ~/.claude / ~/.codex / VSCode storage.
 */

import { test, expect, describe } from "bun:test";
import { appendFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  agentsForWorktree,
  resolveCodexTerminalOwners,
  claudeProjectDirForCwd,
  readJsonlField,
  readClaudeSessionMeta,
  clearClaudeMetaCache,
  scanClaudeJsonl,
  scanClaudeUserMessages,
  clearClaudeUserScanCache,
  scanCodexMessageCount,
  scanCodexContextTokens,
  scanCodexTokenUsage,
  readCodexSessionOverview,
  clearCodexScanCache,
  findCodexSessionSourceById,
  scanClaude,
  scanCodex,
  scanCopilot,
  scanImported,
  groupSessionsByFolder,
  type AgentSession,
} from "../src/agents";

async function tempDir(prefix = "supergit-agents-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

test("Codex terminal ownership requires exact process, lifetime and unambiguous session evidence", async () => {
  const root = await tempDir();
  const path = join(root, "logs_2.sqlite");
  const db = new Database(path, {create:true});
  db.exec("create table logs (ts integer, thread_id text, process_uuid text)");
  const insert = db.query("insert into logs values (?,?,?)");
  insert.run(110,"right","pid:42:current");
  insert.run(90,"old","pid:42:previous");
  insert.run(110,"other","pid:420:unrelated");
  const terminal = {id:"t",agent:"codex",ownerId:"__new__:codex:t",pid:42,cwd:"/repo",createdAt:new Date(100_000).toISOString()};
  const sessions = ["right","old","other"].map(sessionId => ({agent:"codex",cwd:"/repo",sessionId}) as AgentSession);
  expect(await resolveCodexTerminalOwners([terminal],sessions,path)).toEqual(new Map([["t","right"]]));
  expect(await resolveCodexTerminalOwners([{...terminal,cwd:"/elsewhere"}],sessions,path)).toEqual(new Map());
  expect(await resolveCodexTerminalOwners([{...terminal,ownerId:"already-linked"}],sessions,path)).toEqual(new Map());
  insert.run(120,"other","pid:42:current");
  expect(await resolveCodexTerminalOwners([terminal],sessions,path)).toEqual(new Map());
  db.close();
  expect(await resolveCodexTerminalOwners([terminal],sessions,join(root,"missing.sqlite"))).toEqual(new Map());
});

describe("readJsonlField", () => {
  test("returns null when file is missing", async () => {
    expect(await readJsonlField("/no/such/file", "cwd")).toBeNull();
  });

  test("returns null when no line has the field", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(file, '{"type":"summary"}\n{"foo":"bar"}\n');
    expect(await readJsonlField(file, "cwd")).toBeNull();
  });

  test("returns the first string value of the field", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      '{"type":"summary"}\n{"cwd":"/Users/taylor/foo","other":1}\n{"cwd":"/other"}\n',
    );
    expect(await readJsonlField(file, "cwd")).toBe("/Users/taylor/foo");
  });

  test("skips non-JSON lines without throwing", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(file, 'garbage\n{not json\n{"cwd":"/ok"}\n');
    expect(await readJsonlField(file, "cwd")).toBe("/ok");
  });
});

describe("readClaudeSessionMeta", () => {
  test("finds the human prompt past Claude image sizing instructions", async () => {
    const file = join(await tempDir(), "image.jsonl");
    const hint = "[Image: original 1600x1200, displayed at 800x600. Multiply coordinates by 2.00 to map to original image.]";
    const row = (...texts: string[]) => JSON.stringify({
      type: "user", message: { role: "user", content: texts.map(text => ({ type: "text", text })) },
    });
    await writeFile(file, [row(hint, "Check the crop"), row(hint)].join("\n"));
    expect((await readClaudeSessionMeta(file)).lastUserMessage).toBe("Check the crop");
    expect((await scanClaudeUserMessages(file)).lastUserMessages).toEqual(["Check the crop"]);
  });

  test("returns empty object when file is missing", async () => {
    expect(await readClaudeSessionMeta("/no/such/file")).toEqual({});
  });

  test("prefers an explicit summary over the first user message", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ type: "summary", summary: "Fix auth bug" }),
        JSON.stringify({
          type: "user",
          cwd: "/proj",
          message: { role: "user", content: "long unrelated prompt" },
        }),
      ].join("\n"),
    );
    const r = await readClaudeSessionMeta(file);
    expect(r.title).toBe("Fix auth bug");
    expect(r.cwd).toBe("/proj");
  });

  test("falls back to the first user message text", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      JSON.stringify({
        type: "user",
        cwd: "/proj",
        message: { role: "user", content: "Please update the README" },
      }),
    );
    expect((await readClaudeSessionMeta(file)).title).toBe(
      "Please update the README",
    );
  });

  test("strips <ide_*> wrappers before using the user text as a title", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      JSON.stringify({
        type: "user",
        cwd: "/proj",
        message: {
          role: "user",
          content:
            "<ide_opened_file>opened /a.ts</ide_opened_file>\nLet's refactor it",
        },
      }),
    );
    expect((await readClaudeSessionMeta(file)).title).toBe("Let's refactor it");
  });

  test("handles array-style content blocks", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      JSON.stringify({
        type: "user",
        cwd: "/proj",
        message: {
          role: "user",
          content: [{ type: "text", text: "Implement the feature" }],
        },
      }),
    );
    expect((await readClaudeSessionMeta(file)).title).toBe(
      "Implement the feature",
    );
  });

  test("truncates titles longer than 120 chars with an ellipsis", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    const longPrompt = "x ".repeat(200).trim();
    await writeFile(
      file,
      JSON.stringify({
        type: "user",
        cwd: "/proj",
        message: { role: "user", content: longPrompt },
      }),
    );
    const r = await readClaudeSessionMeta(file);
    expect(r.title?.length).toBeLessThanOrEqual(120);
    expect(r.title?.endsWith("…")).toBe(true);
  });

  test("falls back to the last user message when the first is empty after stripping wrappers", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        // First user message: pure command wrapper that becomes empty after
        // cleanForTitle().
        JSON.stringify({
          type: "user",
          cwd: "/proj",
          message: {
            role: "user",
            content: "<command-name>/init</command-name>",
          },
        }),
        // Later user message with real text.
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "Make the dashboard live-update sessions",
          },
        }),
      ].join("\n"),
    );
    expect((await readClaudeSessionMeta(file)).title).toBe(
      "Make the dashboard live-update sessions",
    );
  });

  test("returns the most recent user message in lastUserMessage", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          cwd: "/proj",
          message: { role: "user", content: "first ask" },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "follow-up question" },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "and one more thing" },
        }),
      ].join("\n"),
    );
    const meta = await readClaudeSessionMeta(file);
    expect(meta.lastUserMessage).toBe("and one more thing");
  });

  test("ignores a trailing task-notification for title/lastUserMessage", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          cwd: "/proj",
          message: { role: "user", content: "find the publish flow" },
        }),
        JSON.stringify({
          type: "user",
          origin: { kind: "task-notification" },
          message: {
            role: "user",
            content:
              "<task-notification>\n<task-id>b2l2l1qys</task-id>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>",
          },
        }),
      ].join("\n"),
    );
    const meta = await readClaudeSessionMeta(file);
    expect(meta.title).toBe("find the publish flow");
    expect(meta.lastUserMessage).toBe("find the publish flow");
  });

  test("falls back to the first assistant text when no user text exists", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          cwd: "/proj",
          message: {
            role: "user",
            content: "<ide_opened_file>/a.ts</ide_opened_file>",
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "I'll read the file first." }],
          },
        }),
      ].join("\n"),
    );
    expect((await readClaudeSessionMeta(file)).title).toBe(
      "I'll read the file first.",
    );
  });

  test("returns cached result when mtimeMs matches", async () => {
    clearClaudeMetaCache();
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      '{"cwd":"/a"}\n{"type":"user","message":{"content":[{"type":"text","text":"hello"}]}}\n',
    );
    const first = await readClaudeSessionMeta(file, 1000);
    expect(first.cwd).toBe("/a");
    expect(first.title).toBe("hello");
    // Overwrite file with different content but same mtimeMs → cache hit
    await writeFile(
      file,
      '{"cwd":"/b"}\n{"type":"user","message":{"content":[{"type":"text","text":"world"}]}}\n',
    );
    const second = await readClaudeSessionMeta(file, 1000);
    expect(second.cwd).toBe("/a");
    expect(second.title).toBe("hello");
  });

  test("session list and tooltip agree after a same-mtime append", async () => {
    const root = await tempDir();
    const dir = join(root, "project");
    await mkdir(dir);
    const file = join(dir, "demo.jsonl");
    const line = (content: string) => JSON.stringify({
      type: "user", cwd: "/example", message: { content },
    }) + "\n";
    await writeFile(file, line("first"));
    await utimes(file, 1000, 1000);
    expect((await scanClaude(root))[0]?.lastUserMessage).toBe("first");
    await writeFile(file, line("second"), { flag: "a" });
    await utimes(file, 1000, 1000);
    expect((await scanClaude(root))[0]).toMatchObject({
      lastUserMessage: "second", lastUserMessages: ["first", "second"], messageCount: 2,
    });
  });

  test("invalidates cache when mtimeMs changes", async () => {
    clearClaudeMetaCache();
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      '{"cwd":"/a"}\n{"type":"user","message":{"content":[{"type":"text","text":"hello"}]}}\n',
    );
    await readClaudeSessionMeta(file, 1000);
    await writeFile(
      file,
      '{"cwd":"/b"}\n{"type":"user","message":{"content":[{"type":"text","text":"world"}]}}\n',
    );
    const refreshed = await readClaudeSessionMeta(file, 2000);
    expect(refreshed.cwd).toBe("/b");
    expect(refreshed.title).toBe("world");
  });

  test("without mtimeMs always reads from disk", async () => {
    clearClaudeMetaCache();
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      '{"cwd":"/a"}\n{"type":"user","message":{"content":[{"type":"text","text":"hello"}]}}\n',
    );
    await readClaudeSessionMeta(file);
    await writeFile(
      file,
      '{"cwd":"/b"}\n{"type":"user","message":{"content":[{"type":"text","text":"world"}]}}\n',
    );
    const second = await readClaudeSessionMeta(file);
    expect(second.cwd).toBe("/b");
    expect(second.title).toBe("world");
  });
});

describe("scanClaudeUserMessages", () => {
  test("racing readers publish one append and keep previous UI snapshots immutable", async () => {
    const file = join(await tempDir(), "live.jsonl");
    const assistant = (tokens: number) => JSON.stringify({
      type: "assistant", message: { model: "test", usage: { input_tokens: tokens } },
    }) + "\n";
    await writeFile(file, assistant(11));
    const first = await scanClaudeUserMessages(file, 1);
    await writeFile(file, assistant(13), { flag: "a" });
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      scanClaudeUserMessages(file, 2)));
    for (const result of results) {
      expect(result.totalMessageCount).toBe(2);
      expect(result.pricingUsage?.[0]?.usage.input).toBe(24);
      expect(result.lastContextTokens).toBe(13);
    }
    expect(first.totalMessageCount).toBe(1);
    expect(first.pricingUsage?.[0]?.usage.input).toBe(11);
  });

  test("a split UTF-8 prompt and first usage survive incremental reads, even with one mtime", async () => {
    const file = join(await tempDir(), "split.jsonl");
    const user = Buffer.from('{"type":"user","message":{"content":"hi 🌲"}}\r\n');
    const split = user.indexOf("🌲") + 2;
    const assistant = '{"type":"assistant","message":{"usage":{"input_tokens":42}}}';
    await writeFile(file, user.subarray(0, split));
    expect((await scanClaudeUserMessages(file, 1)).totalMessageCount).toBe(0);
    await writeFile(file, Buffer.concat([user.subarray(split), Buffer.from(assistant.slice(0, -2))]), { flag: "a" });
    const partial = await scanClaudeUserMessages(file, 1);
    expect(partial.lastUserMessages).toEqual(["hi 🌲"]);
    expect(partial.totalMessageCount).toBe(1);
    await writeFile(file, "}}", { flag: "a" });
    const complete = await scanClaudeUserMessages(file, 1);
    expect(complete.totalMessageCount).toBe(2);
    expect(complete.lastContextTokens).toBe(42);
    expect(complete.pricingUsageExact).toBe(true);
    await writeFile(file, "\n", { flag: "a" });
    expect(await scanClaudeUserMessages(file, 1)).toEqual(complete);
  });

  test("a longer replacement log discards old messages and pricing", async () => {
    const file = join(await tempDir(), "rewritten.jsonl");
    await writeFile(file, '{"type":"assistant","message":{"usage":{"input_tokens":10}}}\n');
    await scanClaudeUserMessages(file, 1);
    await writeFile(file, '{"type":"user","message":{"content":"new conversation after a rewrite"}}\n');
    const result = await scanClaudeUserMessages(file, 2);
    expect(result.firstUserMessage).toBe("new conversation after a rewrite");
    expect(result.lastContextTokens).toBeUndefined();
    expect(result.pricingUsage).toBeUndefined();
    expect(result.totalMessageCount).toBe(1);
  });

  test("full scans stop at their opening size even while more records arrive", async () => {
    const file = join(await tempDir(), "active.jsonl");
    const text = "a".repeat(300_000) + "\n";
    await writeFile(file, text);
    const batches: string[] = [];
    const size = await scanClaudeJsonl(file, (batch) => {
      if (!batches.length) appendFileSync(file, "next\n");
      batches.push(batch);
    });
    expect(size).toBe(text.length);
    expect(batches).toEqual([text.trimEnd()]);
  });

  test("backfill cannot replace a newer truncated session with old counts", async () => {
    const file = join(await tempDir(), "compact.jsonl");
    await writeFile(file, '{"type":"user","message":{"content":"old"}}\n'.repeat(5000));
    expect((await scanClaudeUserMessages(file, 1)).totalMessageCount).toBe(0);
    await writeFile(file, '{"type":"user","message":{"content":"new"}}\n');
    const fresh = await scanClaudeUserMessages(file, 2);
    expect(fresh.firstUserMessage).toBe("new");
    await Bun.sleep(125);
    expect(await scanClaudeUserMessages(file, 2)).toBe(fresh);
  });

  test("full scans deliver batches of whole lines with exact byte offsets", async () => {
    const file = join(await tempDir(), "large.jsonl");
    const prefix = '{"type":"user","message":{"content":"';
    const lines = [
      prefix + "x".repeat(256 * 1024 - prefix.length - 1) + '🌲"}}',
      JSON.stringify({ type: "assistant", content: "a".repeat(300_000) }),
      JSON.stringify({ type: "user", message: { content: "last" } }),
    ];
    const body = lines.join("\n");
    await writeFile(file, body);
    const batches: string[] = [];
    const offset = await scanClaudeJsonl(file, (batch) => batches.push(batch));
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flatMap((batch) => batch.split("\n"))).toEqual(lines);
    expect(offset).toBe(Buffer.byteLength(body));
  });

  test("backfill finishes while fresh tail polls keep appending messages", async () => {
    const file = join(await tempDir(), "growing.jsonl");
    const line = (n: number) => JSON.stringify({ type: "user", message: { content: String(n) } }) + "\n";
    await writeFile(file, line(0).repeat(3000));
    expect((await scanClaudeUserMessages(file, 1)).totalMessageCount).toBe(0);
    for (let i = 1; i <= 80; i++) {
      await Bun.sleep(10);
      await writeFile(file, line(i), { flag: "a" });
      const result = await scanClaudeUserMessages(file, i + 1);
      expect(result.lastUserMessages.at(-1)).toBe(String(i));
      if (result.totalMessageCount > 0) {
        expect(result.totalMessageCount).toBe(3000 + i);
        expect(result.firstUserMessage).toBe("0");
        return;
      }
    }
    throw new Error("Every append restarted backfill");
  });

  test("a short unterminated line cannot hide a rewritten preceding record", async () => {
    const file = join(await tempDir(), "replaced.jsonl");
    const line = (value: string) => JSON.stringify({ type: "user", message: { content: value } }) + "\n";
    await writeFile(file, line("old") + "{");
    await scanClaudeUserMessages(file, 1);
    await writeFile(file, line("new") + line("last"));
    const next = await scanClaudeUserMessages(file, 2);
    expect(next.lastUserMessages).toEqual(["new", "last"]);
  });

  test("background scans count long records and resume at the next byte", async () => {
    const file = join(await tempDir(), "large.jsonl");
    const lines = [
      JSON.stringify({ type: "user", message: { content: "🌲 begin" } }),
      JSON.stringify({
        type: "assistant",
        message: { content: "a".repeat(270_000), usage: { input_tokens: 123 } },
      }),
      JSON.stringify({ type: "user", message: { content: "second" } }),
    ];
    await writeFile(file, lines.join("\n"));
    let result = await scanClaudeUserMessages(file, 1);
    expect(result.totalMessageCount).toBe(0);
    for (let i = 0; i < 100 && !result.pricingUsageExact; i++) {
      await Bun.sleep(10);
      result = await scanClaudeUserMessages(file, 1);
    }
    expect(result.totalMessageCount).toBe(3);
    expect(result.lastUserMessages).toEqual(["🌲 begin", "second"]);
    expect(result.lastContextTokens).toBe(123);
    expect(result.pricingUsageExact).toBe(true);
    await writeFile(file, "\n" + lines[2], { flag: "a" });
    const next = await scanClaudeUserMessages(file, 2);
    expect(next.totalMessageCount).toBe(4);
    expect(next.lastUserMessages).toEqual(["🌲 begin", "second", "second"]);
  });

  test("returns empty stats when the file is missing", async () => {
    expect(await scanClaudeUserMessages("/no/such/file")).toEqual({
      lastUserMessages: [],
      userMessageCount: 0,
      totalMessageCount: 0,
      recentMessageCount: 0,
    });
  });

  test("totalMessageCount sums user + assistant turns, skips tool_result-only", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        // 1 real user
        JSON.stringify({
          type: "user",
          cwd: "/proj",
          message: { role: "user", content: "hi" },
        }),
        // 1 assistant
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: "hello" },
        }),
        // tool result wrapped as a user message — should NOT count
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }],
          },
        }),
        // 1 more user
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "again" },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.totalMessageCount).toBe(3);
    expect(stats.userMessageCount).toBe(2);
  });

  test("captures first user message, last 3, and total count", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    const lines: string[] = [];
    for (let i = 1; i <= 7; i++) {
      lines.push(
        JSON.stringify({
          type: "user",
          message: { role: "user", content: `prompt ${i}` },
        }),
      );
    }
    await writeFile(file, lines.join("\n"));
    const stats = await scanClaudeUserMessages(file);
    expect(stats.firstUserMessage).toBe("prompt 1");
    expect(stats.lastUserMessages).toEqual([
      "prompt 5",
      "prompt 6",
      "prompt 7",
    ]);
    expect(stats.userMessageCount).toBe(7);
  });

  test("returns fewer than 3 in lastUserMessages when there aren't that many", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "only ask" },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.firstUserMessage).toBe("only ask");
    expect(stats.lastUserMessages).toEqual(["only ask"]);
    expect(stats.userMessageCount).toBe(1);
  });

  test("skips lines whose user content is empty after stripping wrappers", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "<command-name>/init</command-name>",
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "real prompt" },
        }),
        JSON.stringify({ type: "assistant", message: { content: "ack" } }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.firstUserMessage).toBe("real prompt");
    expect(stats.userMessageCount).toBe(1);
    expect(stats.lastUserMessages).toEqual(["real prompt"]);
  });

  test("skips Claude turn-aborted control messages", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content:
              "<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>",
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "continue plz" },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.firstUserMessage).toBe("continue plz");
    expect(stats.userMessageCount).toBe(1);
    expect(stats.lastUserMessages).toEqual(["continue plz"]);
  });

  test("skips harness-injected task-notification messages", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "find the publish flow" },
        }),
        JSON.stringify({
          type: "user",
          origin: { kind: "task-notification" },
          message: {
            role: "user",
            content:
              "<task-notification>\n<task-id>b2l2l1qys</task-id>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>",
          },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.firstUserMessage).toBe("find the publish flow");
    expect(stats.userMessageCount).toBe(1);
    expect(stats.lastUserMessages).toEqual(["find the publish flow"]);
  });

  test("caps each captured message to a reasonable length", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    const huge = "y ".repeat(800).trim();
    await writeFile(
      file,
      JSON.stringify({
        type: "user",
        message: { role: "user", content: huge },
      }),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.firstUserMessage?.length ?? 0).toBeLessThanOrEqual(400);
    expect(stats.firstUserMessage?.endsWith("…")).toBe(true);
  });

  test("captures lastContextTokens + model from the most recent assistant usage", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "hi" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: "hello",
            usage: {
              input_tokens: 3,
              cache_creation_input_tokens: 100,
              cache_read_input_tokens: 0,
              output_tokens: 5,
            },
          },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "again" },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-4-7",
            content: "ok",
            usage: {
              input_tokens: 4,
              cache_creation_input_tokens: 1000,
              cache_read_input_tokens: 50000,
              output_tokens: 7,
            },
          },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.lastContextTokens).toBe(4 + 1000 + 50000);
    expect(stats.model).toBe("claude-opus-4-7");
    expect(stats.pricingUsage).toEqual([
      {
        model: "claude-sonnet-4-6",
        at: undefined,
        standardOnly: true,
        usage: {
          input: 103,
          cachedInput: 0,
          cacheWriteInput: 100,
          output: 5,
          reasoningOutput: 0,
          total: 108,
        },
      },
      {
        model: "claude-opus-4-7",
        at: undefined,
        standardOnly: true,
        usage: {
          input: 51_004,
          cachedInput: 50_000,
          cacheWriteInput: 1_000,
          output: 7,
          reasoningOutput: 0,
          total: 51_011,
        },
      },
    ]);
  });

  test("ignores assistant turns without a usage block when picking the latest", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: "first",
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 1,
            },
          },
        }),
        // Subsequent assistant turn with no usage — must not clobber the
        // previous good reading.
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: "later, no usage" },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.lastContextTokens).toBe(10);
    expect(stats.model).toBe("claude-sonnet-4-6");
  });

  test("returns undefined context tokens when no assistant turn carries usage", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "hi" },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: "no usage block here" },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.lastContextTokens).toBeUndefined();
    expect(stats.model).toBeUndefined();
  });

  test("a compact_boundary AFTER the last usage clears the reading (post-/compact, awaiting next turn)", async () => {
    // Mirrors what Claude Code writes in real sessions: a usage-bearing
    // assistant turn, then a `system / compact_boundary` line. Until a
    // NEW assistant turn lands with fresh usage, the previous reading
    // is stale — show nothing rather than the pre-compact value.
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-4-7",
            content: "before compact",
            usage: {
              input_tokens: 5,
              cache_creation_input_tokens: 100_000,
              cache_read_input_tokens: 100_000,
              output_tokens: 50,
            },
          },
        }),
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          content: "Conversation compacted",
          compactMetadata: { trigger: "auto", preTokens: 200_005 },
        }),
        // Post-compact "continued from previous" user message exists
        // in real files; including it to prove the parser doesn't
        // accidentally treat the summary as a new usage reading.
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content:
              "This session is being continued from a previous conversation that ran out of context.",
          },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.lastContextTokens).toBeUndefined();
  });

  test("a fresh assistant usage AFTER a compact_boundary overrides the reset (chip refills)", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-4-7",
            content: "before",
            usage: {
              input_tokens: 5,
              cache_creation_input_tokens: 100_000,
              cache_read_input_tokens: 100_000,
              output_tokens: 50,
            },
          },
        }),
        JSON.stringify({
          type: "system",
          subtype: "compact_boundary",
          compactMetadata: { trigger: "manual", preTokens: 200_005 },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            model: "claude-opus-4-7",
            content: "after compact",
            usage: {
              input_tokens: 1,
              cache_creation_input_tokens: 5_000,
              cache_read_input_tokens: 0,
              output_tokens: 20,
            },
          },
        }),
      ].join("\n"),
    );
    const stats = await scanClaudeUserMessages(file);
    expect(stats.lastContextTokens).toBe(5_001);
    expect(stats.model).toBe("claude-opus-4-7");
  });

  test("incremental scan: appended lines update counts without re-reading the whole file", async () => {
    clearClaudeUserScanCache();
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    const line1 = JSON.stringify({
      type: "user",
      message: { content: "first" },
    });
    const line2 = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "reply" }] },
    });
    await writeFile(file, line1 + "\n" + line2 + "\n");
    const s1 = await stat(file);
    const first = await scanClaudeUserMessages(file, s1.mtimeMs);
    // Small file → full scan inline, counts are accurate immediately.
    expect(first.userMessageCount).toBe(1);
    expect(first.totalMessageCount).toBe(2);
    expect(first.lastUserMessages).toEqual(["first"]);

    // Append a new user message.
    const { appendFile } = await import("node:fs/promises");
    const line3 = JSON.stringify({
      type: "user",
      message: { content: "second prompt" },
    });
    await appendFile(file, line3 + "\n");
    const s2 = await stat(file);
    const second = await scanClaudeUserMessages(file, s2.mtimeMs);
    // Incremental: only the appended bytes were parsed.
    expect(second.userMessageCount).toBe(2);
    expect(second.totalMessageCount).toBe(3);
    expect(second.lastUserMessages).toEqual(["first", "second prompt"]);
  });
});

describe("scanClaude", () => {
  test("returns empty when root does not exist", async () => {
    expect(await scanClaude("/no/such/claude/root")).toEqual([]);
  });

  test("returns empty when root exists but is empty", async () => {
    expect(await scanClaude(await tempDir())).toEqual([]);
  });

  test("picks up jsonl sessions with cwd metadata", async () => {
    const root = await tempDir();
    const proj = join(root, "-Users-taylor-git-supergit");
    await mkdir(proj, { recursive: true });
    await writeFile(
      join(proj, "abc-123.jsonl"),
      '{"type":"summary","summary":"x"}\n{"cwd":"/Users/taylor/git/supergit","type":"user"}\n',
    );

    const sessions = await scanClaude(root);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.agent).toBe("claude");
    expect(sessions[0]?.cwd).toBe(resolve("/Users/taylor/git/supergit"));
    expect(sessions[0]?.sessionId).toBe("abc-123");
  });

  test("skips files without a cwd field", async () => {
    const root = await tempDir();
    const proj = join(root, "-x");
    await mkdir(proj, { recursive: true });
    await writeFile(join(proj, "empty.jsonl"), '{"type":"summary"}\n');
    expect(await scanClaude(root)).toEqual([]);
  });
});

describe("scanCodexMessageCount", () => {
  test("returns 0 when the file is missing", async () => {
    expect(await scanCodexMessageCount("/no/such/file")).toBe(0);
  });

  test("counts 0.130 response_item user/assistant pairs, skips developer/system + events", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "x", cwd: "/p" },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "task_started" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "policy" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "yo" }],
          },
        }),
      ].join("\n"),
    );
    expect(await scanCodexMessageCount(file)).toBe(2);
  });

  test("counts pre-0.130 flat-format role+content lines", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ role: "user", content: "hi", cwd: "/p" }),
        JSON.stringify({ role: "assistant", content: "yo" }),
        JSON.stringify({ role: "user", content: "again" }),
      ].join("\n"),
    );
    expect(await scanCodexMessageCount(file)).toBe(3);
  });

  test("handles developer messages with XML-like permission tags (not counted)", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "x", cwd: "/p" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [
              {
                type: "input_text",
                text: "<permissions instructions>\nFilesystem sandboxing defines which files can be read or written.\n</permissions>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [
              {
                type: "input_text",
                text: "<app-context>\n# Codex desktop context\n- You are running inside the Codex desktop app\n</app-context>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<environment_context>\n  <cwd>/Users/test/proj</cwd>\n  <shell>zsh</shell>\n</environment_context>\nFix the bug in main.ts",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "I'll fix that bug now." }],
          },
        }),
      ].join("\n"),
    );
    // Only user + assistant count; developer messages with XML tags are skipped.
    expect(await scanCodexMessageCount(file)).toBe(2);
  });

  test("handles messages containing 'user' or 'assistant' as text without false positives", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "x", cwd: "/p" },
        }),
        // An event_msg that happens to contain "user" and "assistant" in its data
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "tool_result",
            data: "The user said hello to the assistant.",
          },
        }),
        // A real user message
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hello" }],
          },
        }),
      ].join("\n"),
    );
    expect(await scanCodexMessageCount(file)).toBe(1);
  });

  test("counts messages with large base_instructions in session_meta", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    // Simulate a 25KB session_meta (like real Codex 0.130+)
    const bigMeta = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "big-meta",
        cwd: "/proj",
        base_instructions: { text: "System prompt: " + "x".repeat(25_000) },
      },
    });
    await writeFile(
      file,
      [
        bigMeta,
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "hello" }],
          },
        }),
      ].join("\n"),
    );
    expect(await scanCodexMessageCount(file)).toBe(2);
  });
});

describe("scanCodexContextTokens", () => {
  test("returns 0 when the file is missing", async () => {
    expect(await scanCodexContextTokens("/no/such/file")).toBe(0);
  });

  test("estimates from 0.130 response_item content as chars/4", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    // 8-char user text + 12-char assistant text = 20 chars → 5 tokens.
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "x", cwd: "/p" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "abcdefgh" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ABCDEFGHIJKL" }],
          },
        }),
        // developer/system messages must not contribute
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: "MASSIVE POLICY TEXT" }],
          },
        }),
      ].join("\n"),
    );
    expect(await scanCodexContextTokens(file)).toBe(5);
  });

  test("estimates from pre-0.130 flat role+content lines", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    // 4 + 8 = 12 chars → 3 tokens
    await writeFile(
      file,
      [
        JSON.stringify({ role: "user", content: "abcd", cwd: "/p" }),
        JSON.stringify({ role: "assistant", content: "ABCDEFGH" }),
      ].join("\n"),
    );
    expect(await scanCodexContextTokens(file)).toBe(3);
  });
});

describe("scanCodexTokenUsage", () => {
  test("returns all-undefined on a missing file", async () => {
    expect(await scanCodexTokenUsage("/no/such/file")).toEqual({
      lastInputTokens: undefined,
      modelContextWindow: undefined,
      model: undefined,
    });
  });

  test("returns all-undefined when no token_count events are present", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "x", cwd: "/p" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        }),
      ].join("\n"),
    );
    expect(await scanCodexTokenUsage(file)).toEqual({
      lastInputTokens: undefined,
      modelContextWindow: undefined,
      model: undefined,
    });
  });

  test("ignores token_count events whose info is null (no tokens yet)", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "event_msg",
          payload: { type: "token_count", info: null },
        }),
      ].join("\n"),
    );
    expect(await scanCodexTokenUsage(file)).toEqual({
      lastInputTokens: undefined,
      modelContextWindow: undefined,
      model: undefined,
    });
  });

  test("uses Codex's post-compaction context snapshot as the current context size", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "session-1", cwd: "/p" },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 7_212_290,
                output_tokens: 29_569,
                total_tokens: 7_241_859,
              },
              last_token_usage: {
                input_tokens: 0,
                cached_input_tokens: 0,
                output_tokens: 0,
                reasoning_output_tokens: 0,
                total_tokens: 14_484,
              },
              model_context_window: 258_400,
            },
          },
        }),
      ].join("\n"),
    );

    expect(await scanCodexTokenUsage(file)).toMatchObject({
      lastInputTokens: 14_484,
      modelContextWindow: 258_400,
    });
    const fileSize = (await stat(file)).size;
    expect(await readCodexSessionOverview(file, fileSize)).toMatchObject({
      contextTokens: 14_484,
      contextTokensExact: true,
    });
  });

  test("extracts last_token_usage.input_tokens + model_context_window from the latest token_count event", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    // Two token_count events; the later one wins.
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-5.5", cwd: "/p" },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 50,
                reasoning_output_tokens: 10,
                total_tokens: 150,
              },
              last_token_usage: {
                input_tokens: 100,
                cached_input_tokens: 0,
                output_tokens: 50,
                reasoning_output_tokens: 10,
                total_tokens: 150,
              },
              model_context_window: 258_400,
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 242_571,
                cached_input_tokens: 144_896,
                output_tokens: 2_775,
                reasoning_output_tokens: 1_106,
                total_tokens: 245_346,
              },
              last_token_usage: {
                input_tokens: 49_868,
                cached_input_tokens: 20_864,
                output_tokens: 670,
                reasoning_output_tokens: 496,
                total_tokens: 50_538,
              },
              model_context_window: 258_400,
            },
          },
        }),
      ].join("\n"),
    );
    const usage = await scanCodexTokenUsage(file);
    // We expose `lastInputTokens` as "what the model saw on the most
    // recent turn" — that's Codex's analog of Claude's full input
    // (input_tokens already includes cached_input_tokens, unlike
    // Claude's disjoint cache_read / cache_creation split, so we DO
    // NOT add cached_input_tokens on top).
    expect(usage.lastInputTokens).toBe(49_868);
    expect(usage.modelContextWindow).toBe(258_400);
    expect(usage.model).toBe("gpt-5.5");
    expect(usage.pricingUsage).toEqual({
      input: 242_571,
      cachedInput: 144_896,
      cacheWriteInput: 0,
      output: 2_775,
      reasoningOutput: 1_106,
      total: 245_346,
    });
  });

  test("records the last real message timestamp instead of a later file event", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          timestamp: "2026-09-05T10:00:00.000Z",
          type: "response_item",
          payload: { type: "message", role: "user", content: "question" },
        }),
        JSON.stringify({
          timestamp: "2026-09-05T10:01:00.000Z",
          type: "response_item",
          payload: { type: "message", role: "assistant", content: "answer" },
        }),
        JSON.stringify({
          timestamp: "2026-09-06T09:00:00.000Z",
          type: "event_msg",
          payload: { type: "thread_settings_applied" },
        }),
      ].join("\n"),
    );

    const overview = await readCodexSessionOverview(
      file,
      (await stat(file)).size,
    );
    expect(overview.lastMessageTs).toBe("2026-09-05T10:01:00.000Z");
  });

  test("uses the latest turn_context.payload.model when multiple are present", async () => {
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-5", cwd: "/p" },
        }),
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-5.5", cwd: "/p" },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 1,
                cached_input_tokens: 0,
                output_tokens: 0,
                reasoning_output_tokens: 0,
                total_tokens: 1,
              },
              last_token_usage: {
                input_tokens: 1,
                cached_input_tokens: 0,
                output_tokens: 0,
                reasoning_output_tokens: 0,
                total_tokens: 1,
              },
              model_context_window: 200_000,
            },
          },
        }),
      ].join("\n"),
    );
    const usage = await scanCodexTokenUsage(file);
    expect(usage.model).toBe("gpt-5.5");
    expect(usage.lastInputTokens).toBe(1);
    expect(usage.modelContextWindow).toBe(200_000);
  });
});

describe("scanCodex", () => {
  test("returns empty when no candidate root exists", async () => {
    expect(await scanCodex(["/no/such/root"])).toEqual([]);
  });

  test("returns sessions from the first root that exists (flat layout)", async () => {
    const a = await tempDir("supergit-codex-a-");
    const b = await tempDir("supergit-codex-b-");
    await writeFile(
      join(b, "session-1.jsonl"),
      '{"cwd":"/Users/taylor/codex/proj","type":"event"}\n',
    );
    const sessions = await scanCodex(["/missing", a, b]);
    // a exists but is empty -> not returned; b yields one
    expect(sessions).toHaveLength(0); // a is the first existing, but empty
    const sessions2 = await scanCodex([b]);
    expect(sessions2).toHaveLength(1);
    expect(sessions2[0]?.agent).toBe("codex");
    expect(sessions2[0]?.cwd).toBe(resolve("/Users/taylor/codex/proj"));
  });

  test("recurses into date-partitioned subdirs (codex 0.130+ layout)", async () => {
    // Codex 0.130 puts each session at:
    //   ~/.codex/sessions/YYYY/MM/DD/rollout-<iso>-<id>.jsonl
    // and stores cwd + session id under session_meta.payload, not at
    // the top level. Earlier versions used a flat root with a top-level
    // `cwd` field — both must still resolve.
    const root = await tempDir("supergit-codex-recurse-");
    const dated = join(root, "2026", "05", "12");
    await mkdir(dated, { recursive: true });
    await writeFile(
      join(
        dated,
        "rollout-2026-05-12T17-35-32-019e1bc1-9658-7a70-8529-42744e0c08ed.jsonl",
      ),
      JSON.stringify({
        timestamp: "2026-05-12T10:35:34.510Z",
        type: "session_meta",
        payload: {
          id: "019e1bc1-9658-7a70-8529-42744e0c08ed",
          cwd: "/Users/taylor/needle-engine",
          cli_version: "0.130.0",
        },
      }) + "\n",
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.cwd).toBe(resolve("/Users/taylor/needle-engine"));
    // Prefer the payload.id (what `codex resume <id>` accepts) over
    // the filename, which is "rollout-<iso>-<id>" — calling resume
    // with that would fail.
    expect(sessions[0]?.sessionId).toBe("019e1bc1-9658-7a70-8529-42744e0c08ed");
  });

  test("the global history.jsonl is not treated as a session", async () => {
    // ~/.codex/history.jsonl is codex's shell-style command history,
    // not a session file. It has no cwd / no session_meta and would
    // confuse the agent strip if we picked it up.
    const root = await tempDir("supergit-codex-history-");
    // Drop a top-level history-like file with miscellaneous fields.
    await writeFile(
      join(root, "history.jsonl"),
      '{"command":"test","timestamp":"2026-05-12"}\n',
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toEqual([]);
  });

  test("falls back to top-level `cwd` when session_meta isn't present", async () => {
    // Backwards compat: pre-0.130 codex (and the test-codex-rendering
    // fixture) put `cwd` on every line at the top level. Don't break
    // those when adding session_meta support.
    const root = await tempDir("supergit-codex-flat-");
    await writeFile(
      join(root, "flat.jsonl"),
      '{"cwd":"/proj","role":"user","content":"hi"}\n',
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.cwd).toBe(resolve("/proj"));
    expect(sessions[0]?.sessionId).toBe("flat");
  });

  test("resolves Codex subagent session source by id", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-resolve-");
    const dated = join(root, "2026", "07", "03");
    await mkdir(dated, { recursive: true });
    const id = "019f27fe-0f3d-7a50-8371-3344fbaee5d0";
    const file = join(dated, `rollout-2026-07-03T14-39-49-${id}.jsonl`);
    await writeFile(
      file,
      JSON.stringify({
        type: "session_meta",
        payload: { id, cwd: "/Users/taylor/OpenUSD" },
      }) + "\n",
    );

    expect(await findCodexSessionSourceById(id, [root])).toBe(file);
  });

  test("resolves Codex sessions by payload id when filename is not enough", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-resolve-meta-");
    const file = join(root, "flat-session.jsonl");
    await writeFile(
      file,
      JSON.stringify({
        type: "session_meta",
        payload: { id: "payload-session-id", cwd: "/proj" },
      }) + "\n",
    );

    expect(await findCodexSessionSourceById("payload-session-id", [root])).toBe(
      file,
    );
  });

  test("extracts title, firstUserMessage, and lastUserMessages for session previews", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-preview-");
    const file = join(root, "session.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "preview-test", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "developer",
            content: [
              {
                type: "input_text",
                text: "<permissions>sandbox policy</permissions>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Fix the login bug in auth.ts" },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "I'll fix that." }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Now add tests for it" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Also update the README" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Updated." }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Ship it!" }],
          },
        }),
      ].join("\n"),
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.title).toBe("Fix the login bug in auth.ts");
    expect(s.firstUserMessage).toBe("Fix the login bug in auth.ts");
    expect(s.lastUserMessage).toBe("Ship it!");
    expect(s.lastUserMessages).toEqual([
      "Now add tests for it",
      "Also update the README",
      "Ship it!",
    ]);
    expect(s.messageCount).toBe(7); // 4 user + 3 assistant (developer excluded)
    expect(s.fileSizeBytes).toBe((await stat(file)).size);
  });

  test("uses Codex's session index title without losing the first user message", async () => {
    clearCodexScanCache();
    const home = await tempDir("supergit-codex-index-title-");
    const root = join(home, "sessions");
    await mkdir(root, { recursive: true });
    const id = "01a0671a-5a8f-76e3-83de-13fde305f59a";
    await writeFile(
      join(root, `rollout-${id}.jsonl`),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id, cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Please inspect this page" }],
          },
        }),
      ].join("\n"),
    );
    await writeFile(
      join(home, "session_index.jsonl"),
      `${JSON.stringify({
        id,
        thread_name: "Narrate open webpage live",
        updated_at: "2026-09-03T11:50:05.644953Z",
      })}\n`,
    );

    const sessions = await scanCodex([root]);

    expect(sessions[0]?.title).toBe("Narrate open webpage live");
    expect(sessions[0]?.firstUserMessage).toBe("Please inspect this page");
  });

  test("uses Codex's current SQLite thread name when the JSONL index has no title", async () => {
    clearCodexScanCache();
    const home = await tempDir("supergit-codex-sqlite-title-");
    const root = join(home, "sessions");
    await mkdir(root, { recursive: true });
    const id = "01a0779b-7a3d-7cc0-a821-2a20c5c7bb8a";
    await writeFile(
      join(root, `rollout-${id}.jsonl`),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id, cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Install the add-on" }],
          },
        }),
      ].join("\n"),
    );
    await writeFile(
      join(home, "session_index.jsonl"),
      `${JSON.stringify({ id, updated_at: "2026-09-06T21:56:17.378Z" })}\n`,
    );
    const db = new Database(join(home, "state_5.sqlite"), { create: true });
    db.exec("create table threads (id text primary key, title text, name text)");
    db.query("insert into threads (id, title, name) values (?, ?, ?)").run(
      id,
      "Install the add-on",
      "Verify Blender MCP add-on",
    );
    db.close();

    const sessions = await scanCodex([root]);

    expect(sessions[0]?.title).toBe("Verify Blender MCP add-on");
    expect(sessions[0]?.firstUserMessage).toBe("Install the add-on");
  });

  test("skips system-injected user messages for title (AGENTS.md, XML tags)", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-sysinjected-");
    await writeFile(
      join(root, "session.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "sys-test", cwd: "/proj" },
        }),
        // System-injected "user" message (AGENTS.md instructions)
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "# AGENTS.md instructions for /proj\n\n<INSTRUCTIONS>\nDo things\n</INSTRUCTIONS>",
              },
            ],
          },
        }),
        // System-injected "user" message (environment_context XML)
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<environment_context>\n  <cwd>/proj</cwd>\n</environment_context>\nReal user prompt here",
              },
            ],
          },
        }),
        // Real user message
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Fix the auth bug" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        }),
      ].join("\n"),
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.title).toBe("Fix the auth bug");
    expect(s.firstUserMessage).toBe("Fix the auth bug");
  });

  test("skips Codex history replay when choosing the session title", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-history-title-");
    await writeFile(
      join(root, "session.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "history-test", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "The following is the Codex agent history added since your last approval:\nTool call arguments, tool results, retry reason...",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Fix the actual issue" }],
          },
        }),
      ].join("\n"),
    );
    const [session] = await scanCodex([root]);
    expect(session?.title).toBe("Fix the actual issue");
    expect(session?.lastUserMessages).toEqual(["Fix the actual issue"]);
  });

  test("does not list a Codex rollout containing only injected history", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-history-only-");
    await writeFile(
      join(root, "session.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "history-only", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "The following is the Codex agent history added since your last approval:\nTool output from another session",
              },
            ],
          },
        }),
      ].join("\n"),
    );
    expect(await scanCodex([root])).toEqual([]);
  });

  test("does not list Codex guardian auto-review rollouts as sessions", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-guardian-");
    const writeSession = async (
      id: string,
      source: unknown,
      parentThreadId?: string,
    ) => {
      await writeFile(
        join(root, `${id}.jsonl`),
        [
          JSON.stringify({
            type: "session_meta",
            payload: {
              id,
              cwd: "/repo",
              source,
              ...(parentThreadId ? { parent_thread_id: parentThreadId } : {}),
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "Real-looking user text" }],
            },
          }),
        ].join("\n"),
      );
    };
    await writeSession("main", "cli");
    await writeSession("guardian", { subagent: { other: "guardian" } }, "main");
    await writeSession(
      "ordinary-subagent",
      { subagent: { agent_name: "explorer" } },
      "main",
    );

    expect(
      (await scanCodex([root])).map((session) => session.sessionId).sort(),
    ).toEqual(["main", "ordinary-subagent"]);
  });

  test("skips Codex turn-aborted control messages for session previews", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-turn-aborted-");
    await writeFile(
      join(root, "session.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "abort-test", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Fix the overlay" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Working." }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "turn_aborted", reason: "interrupted" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "continue plz" }],
          },
        }),
      ].join("\n"),
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.firstUserMessage).toBe("Fix the overlay");
    expect(s.lastUserMessage).toBe("continue plz");
    expect(s.lastUserMessages).toEqual(["Fix the overlay", "continue plz"]);
  });

  test("tags subagent sessions when multiple share a rollout timestamp", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-subagent-");
    const dated = join(root, "2026", "04", "16");
    await mkdir(dated, { recursive: true });
    // Parent session (most messages)
    await writeFile(
      join(dated, "rollout-2026-04-16T13-29-16-parent-uuid.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "parent-uuid", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Build the feature" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "On it." }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Also add tests" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done." }],
          },
        }),
      ].join("\n"),
    );
    // Subagent session (fewer messages, same rollout timestamp)
    await writeFile(
      join(dated, "rollout-2026-04-16T13-29-16-sub-uuid.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "sub-uuid", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: "<environment_context><cwd>/proj</cwd></environment_context>",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Searched files." }],
          },
        }),
      ].join("\n"),
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(2);
    const parent = sessions.find((s) => s.sessionId === "parent-uuid")!;
    const sub = sessions.find((s) => s.sessionId === "sub-uuid")!;
    expect(parent.title).toBe("Build the feature");
    // Subagent has no real user messages (all system-injected), gets tagged
    expect(sub.title).toBe("subagent");
  });

  test("pre-0.130 flat sessions also get title from first user message", async () => {
    clearCodexScanCache();
    const root = await tempDir("supergit-codex-flat-preview-");
    await writeFile(
      join(root, "old.jsonl"),
      [
        JSON.stringify({
          cwd: "/proj",
          role: "user",
          content: "Refactor the database layer",
        }),
        JSON.stringify({ role: "assistant", content: "Sure." }),
        JSON.stringify({ role: "user", content: "Add connection pooling" }),
      ].join("\n"),
    );
    const sessions = await scanCodex([root]);
    expect(sessions).toHaveLength(1);
    const s = sessions[0]!;
    expect(s.title).toBe("Refactor the database layer");
    expect(s.firstUserMessage).toBe("Refactor the database layer");
    expect(s.lastUserMessage).toBe("Add connection pooling");
  });
});

describe("scanCopilot", () => {
  test("returns empty when root does not exist", async () => {
    expect(await scanCopilot("/no/such/copilot/root")).toEqual([]);
  });

  test("picks up workspaces that have a copilot-chat directory", async () => {
    const root = await tempDir("supergit-copilot-");
    const wsA = join(root, "hash-a");
    const wsB = join(root, "hash-b");
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await writeFile(
      join(wsA, "workspace.json"),
      JSON.stringify({ folder: "file:///Users/taylor/with-copilot" }),
    );
    await mkdir(join(wsA, "github.copilot-chat"), { recursive: true });
    await writeFile(
      join(wsB, "workspace.json"),
      JSON.stringify({ folder: "file:///Users/taylor/without-copilot" }),
    );

    const sessions = await scanCopilot(root);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.agent).toBe("copilot");
    expect(sessions[0]?.cwd).toBe(resolve("/Users/taylor/with-copilot"));
  });

  test("decodes percent-encoded file:// URIs", async () => {
    const root = await tempDir("supergit-copilot-enc-");
    const ws = join(root, "hash-x");
    await mkdir(ws, { recursive: true });
    await writeFile(
      join(ws, "workspace.json"),
      JSON.stringify({ folder: "file:///Users/taylor/has%20space" }),
    );
    await mkdir(join(ws, "github.copilot-chat"), { recursive: true });
    const sessions = await scanCopilot(root);
    expect(sessions[0]?.cwd).toBe(resolve("/Users/taylor/has space"));
  });
});

describe("agentsForWorktree", () => {
  function s(
    cwd: string,
    agent: AgentSession["agent"] = "claude",
    lastActive = "2026-05-12T01:00:00Z",
  ): AgentSession {
    // Real scanners resolve() the cwd, so mirror that here.
    return { agent, cwd: resolve(cwd), lastActive, source: "" };
  }

  test("returns empty when no agent matches", () => {
    const sessions = [s("/elsewhere")];
    expect(agentsForWorktree("/repo", sessions)).toEqual([]);
  });

  test("matches an exact cwd", () => {
    const sessions = [s("/repo")];
    expect(agentsForWorktree("/repo", sessions)).toHaveLength(1);
  });

  test("matches a subdirectory of the worktree", () => {
    const sessions = [s("/repo/sub/dir")];
    expect(agentsForWorktree("/repo", sessions)).toHaveLength(1);
  });

  test("assigns a nested repo session only to its own worktree", () => {
    const parent = resolve("/repo");
    const nested = resolve("/repo/modules/engine");
    const sessions = [s("/repo/src"), s("/repo/modules/engine/src")];
    const registered = [parent, nested];
    expect(
      agentsForWorktree(parent, sessions, registered).map((x) => x.cwd),
    ).toEqual([resolve("/repo/src")]);
    expect(
      agentsForWorktree(nested, sessions, registered).map((x) => x.cwd),
    ).toEqual([resolve("/repo/modules/engine/src")]);
  });

  test("does not match a sibling path with the worktree as prefix", () => {
    const sessions = [s("/repo-sibling")];
    expect(agentsForWorktree("/repo", sessions)).toEqual([]);
  });

  test("sorts results newest-first", () => {
    const sessions = [
      s("/repo", "claude", "2026-05-12T01:00:00Z"),
      s("/repo", "codex", "2026-05-12T02:00:00Z"),
      s("/repo", "copilot", "2026-05-12T00:30:00Z"),
    ];
    const result = agentsForWorktree("/repo", sessions);
    expect(result.map((r) => r.agent)).toEqual(["codex", "claude", "copilot"]);
  });
});

describe("claudeProjectDirForCwd", () => {
  test("encodes / \\ : as -", async () => {
    const root = await tempDir("supergit-cpd-empty-");
    const got = await claudeProjectDirForCwd("C:\\git\\supergit", root);
    expect(got).toBe(join(root, "C--git-supergit"));
  });

  test("reuses an existing case-insensitive match instead of creating a new dir", async () => {
    const root = await tempDir("supergit-cpd-case-");
    // Pre-existing dir was created by Claude with lowercased casing.
    await mkdir(join(root, "c--git-supergit"), { recursive: true });
    const got = await claudeProjectDirForCwd("C:\\git\\supergit", root);
    expect(got).toBe(join(root, "c--git-supergit"));
  });

  test("returns the encoded path even when the projects root does not exist", async () => {
    const root = join(await tempDir("supergit-cpd-noroot-"), "does-not-exist");
    const got = await claudeProjectDirForCwd("/Users/me/proj", root);
    expect(got).toBe(join(root, "-Users-me-proj"));
  });

  test("strips a trailing slash so /path and /path/ land in the same dir", async () => {
    // Real-world bug: a synced session arrived with a trailing-slash cwd,
    // producing `-Users-…-supergit-` instead of `-Users-…-supergit`, so
    // Claude's `--resume` couldn't find it in the canonical no-dash dir.
    const root = await tempDir("supergit-cpd-trailing-");
    const a = await claudeProjectDirForCwd("/Users/me/proj", root);
    const b = await claudeProjectDirForCwd("/Users/me/proj/", root);
    expect(a).toBe(join(root, "-Users-me-proj"));
    expect(b).toBe(a);
  });

  test("strips a trailing backslash on Windows-style paths", async () => {
    const root = await tempDir("supergit-cpd-trailing-bs-");
    const a = await claudeProjectDirForCwd("C:\\git\\supergit", root);
    const b = await claudeProjectDirForCwd("C:\\git\\supergit\\", root);
    expect(b).toBe(a);
  });
});

describe("scanImported", () => {
  test("returns [] when the imported-sessions directory does not exist", async () => {
    const ws = await tempDir("supergit-imported-empty-");
    expect(await scanImported(ws)).toEqual([]);
  });

  test("surfaces claude + codex imports with metadata from the sidecar", async () => {
    const ws = await tempDir("supergit-imported-");
    const claudeDir = join(ws, "imported-sessions", "taylors-mbp", "claude");
    const codexDir = join(ws, "imported-sessions", "alice-desktop", "codex");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    await writeFile(join(claudeDir, "sid-1.jsonl"), '{"hello":"world"}\n');
    await writeFile(
      join(claudeDir, "sid-1.manifest.json"),
      JSON.stringify({
        sid: "sid-1",
        title: "Refactor PTY scrub",
        originMachineLabel: "Taylor's MBP",
        importedAt: "2026-05-30T12:00:00.000Z",
        localRepoPath: "/local/foo",
        localWorktreePath: "/local/foo/.worktrees/feat-x",
      }),
    );

    await writeFile(join(codexDir, "sid-2.jsonl"), "{}\n");
    await writeFile(
      join(codexDir, "sid-2.manifest.json"),
      JSON.stringify({
        sid: "sid-2",
        title: "Codex session",
        originMachineLabel: "Alice desktop",
        localRepoPath: "/local/bar",
      }),
    );

    const sessions = await scanImported(ws);
    expect(sessions.length).toBe(2);

    const c = sessions.find((s) => s.agent === "claude");
    const x = sessions.find((s) => s.agent === "codex");
    expect(c?.title).toBe("Refactor PTY scrub");
    expect(c?.importedFrom).toBe("Taylor's MBP");
    expect(c?.importedAt).toBe("2026-05-30T12:00:00.000Z");
    expect(c?.cwd).toBe(resolve("/local/foo/.worktrees/feat-x"));
    expect(c?.sessionId).toBe("sid-1");
    expect(x?.title).toBe("Codex session");
    expect(x?.cwd).toBe(resolve("/local/bar"));
    expect(x?.importedFrom).toBe("Alice desktop");
    // Codex sidecar carries no importedAt → undefined, not crash.
    expect(x?.importedAt).toBeUndefined();
  });

  test("skips unknown agent subdirs", async () => {
    const ws = await tempDir("supergit-imported-unknown-");
    const dir = join(ws, "imported-sessions", "host", "skynet");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "x.jsonl"), "{}");
    expect(await scanImported(ws)).toEqual([]);
  });

  test("still surfaces a session when its sidecar is missing — best-effort", async () => {
    const ws = await tempDir("supergit-imported-no-sidecar-");
    const dir = join(ws, "imported-sessions", "host", "claude");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "orphan.jsonl"), "{}");

    const sessions = await scanImported(ws);
    expect(sessions.length).toBe(1);
    expect(sessions[0]?.sessionId).toBe("orphan");
    expect(sessions[0]?.title).toBeUndefined();
    expect(sessions[0]?.importedFrom).toBe("host");
  });

  test("claude import with importedJsonlPath points source at the claude-projects file (no sibling JSONL needed)", async () => {
    const ws = await tempDir("supergit-imported-cpd-");
    const cpd = await tempDir("supergit-imported-cpd-root-");
    const sidecarDir = join(ws, "imported-sessions", "taylors-mbp", "claude");
    const projDir = join(cpd, "-local-foo");
    await mkdir(sidecarDir, { recursive: true });
    await mkdir(projDir, { recursive: true });

    const jsonlPath = join(projDir, "sid-9.jsonl");
    await writeFile(jsonlPath, '{"cwd":"/local/foo"}\n');
    await writeFile(
      join(sidecarDir, "sid-9.manifest.json"),
      JSON.stringify({
        sid: "sid-9",
        title: "Claude in projects dir",
        originMachineLabel: "Taylor's MBP",
        localRepoPath: "/local/foo",
        importedJsonlPath: jsonlPath,
      }),
    );
    // Crucially: no sibling jsonl under imported-sessions/.../claude/.
    const sessions = await scanImported(ws);
    expect(sessions.length).toBe(1);
    expect(sessions[0]?.source).toBe(jsonlPath);
    expect(sessions[0]?.sessionId).toBe("sid-9");
    expect(sessions[0]?.importedFrom).toBe("Taylor's MBP");
    expect(sessions[0]?.title).toBe("Claude in projects dir");
  });

  test("drops the entry when the sidecar points at a JSONL that no longer exists", async () => {
    const ws = await tempDir("supergit-imported-dangling-");
    const sidecarDir = join(ws, "imported-sessions", "host", "claude");
    await mkdir(sidecarDir, { recursive: true });
    await writeFile(
      join(sidecarDir, "sid-x.manifest.json"),
      JSON.stringify({
        sid: "sid-x",
        title: "Dangling",
        originMachineLabel: "host",
        localRepoPath: "/local/foo",
        importedJsonlPath: "/no/such/file.jsonl",
      }),
    );
    expect(await scanImported(ws)).toEqual([]);
  });
});

describe("groupSessionsByFolder", () => {
  function s(
    cwd: string,
    agent: AgentSession["agent"] = "claude",
    lastActive = "2026-05-12T01:00:00Z",
  ): AgentSession {
    return { agent, cwd: resolve(cwd), lastActive, source: "" };
  }

  test("groups multiple sessions sharing a cwd into one suggestion", () => {
    const sessions = [
      s("/repo/a", "claude", "2026-05-12T01:00:00Z"),
      s("/repo/a", "codex", "2026-05-12T02:00:00Z"),
      s("/repo/a", "claude", "2026-05-12T00:30:00Z"),
    ];
    const result = groupSessionsByFolder(sessions);
    expect(result).toHaveLength(1);
    expect(result[0]!.sessionCount).toBe(3);
    expect(result[0]!.lastActive).toBe("2026-05-12T02:00:00Z");
    expect(result[0]!.agents).toEqual(["claude", "codex"]);
  });

  test("skips sessions with empty cwd", () => {
    const sessions = [
      {
        agent: "claude",
        cwd: "",
        lastActive: "2026-05-12T01:00:00Z",
        source: "",
      } as AgentSession,
      s("/repo/b"),
    ];
    const result = groupSessionsByFolder(sessions);
    expect(result).toHaveLength(1);
    expect(result[0]!.path).toBe(resolve("/repo/b"));
  });

  test("filters out folders in the suppress set", () => {
    const sessions = [s("/repo/a"), s("/repo/b")];
    const suppress = new Set<string>([
      process.platform === "win32"
        ? resolve("/repo/a").toLowerCase()
        : resolve("/repo/a"),
    ]);
    const result = groupSessionsByFolder(sessions, suppress);
    expect(result).toHaveLength(1);
    expect(result[0]!.path).toBe(resolve("/repo/b"));
  });

  test("sorts suggestions newest-active first", () => {
    const sessions = [
      s("/repo/older", "claude", "2026-05-12T00:00:00Z"),
      s("/repo/newer", "claude", "2026-05-12T05:00:00Z"),
      s("/repo/middle", "claude", "2026-05-12T02:00:00Z"),
    ];
    const result = groupSessionsByFolder(sessions);
    expect(result.map((r) => r.name)).toEqual(["newer", "middle", "older"]);
  });

  test("returns empty when no sessions", () => {
    expect(groupSessionsByFolder([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Codex scan cache: regression tests to prevent full-file-read memory bloat.
// The old implementation read entire multi-hundred-MB JSONL files into memory
// on every 10s poll cycle with no caching.  These tests verify:
// 1. Repeated calls with the same mtime don't re-read the file.
// 2. Large files produce correct results from head/tail + streaming.
// 3. Cache invalidates when mtime changes.
//
// The large fixture is generated at test startup (never committed) and
// mirrors real Codex 0.130+ structure including XML-like tags in
// developer/user messages and a 20KB+ session_meta with base_instructions.
// ---------------------------------------------------------------------------

/** Build a realistic large Codex 0.130+ session JSONL in `dir`.
 *  Returns the path and the exact number of user+assistant messages. */
async function synthesizeLargeCodexSession(
  dir: string,
  opts: { messageCount: number; fillerEvents?: number } = { messageCount: 100 },
): Promise<{ path: string; expectedMessages: number }> {
  const file = join(dir, "rollout-2026-05-25T10-00-00-synth-large-test.jsonl");
  const lines: string[] = [];

  // session_meta with a realistic 20KB+ base_instructions (like real Codex)
  const baseInstructions =
    "You are Codex, a coding agent.\n" + "x".repeat(20_000);
  lines.push(
    JSON.stringify({
      timestamp: "2026-05-25T10:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "synth-large-test",
        timestamp: "2026-05-25T10:00:00.000Z",
        cwd: "/Users/test/git/large-project",
        originator: "Codex Desktop",
        cli_version: "0.130.0",
        source: "vscode",
        model_provider: "openai",
        base_instructions: { text: baseInstructions },
      },
    }),
  );

  // event_msg: task_started
  lines.push(
    JSON.stringify({
      timestamp: "2026-05-25T10:00:01.000Z",
      type: "event_msg",
      payload: { type: "task_started" },
    }),
  );

  // developer message with XML-like permission tags (real Codex does this)
  lines.push(
    JSON.stringify({
      timestamp: "2026-05-25T10:00:01.100Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: "<permissions instructions>\nFilesystem sandboxing policy…\n</permissions>",
          },
        ],
      },
    }),
  );

  // turn_context with model
  lines.push(
    JSON.stringify({
      timestamp: "2026-05-25T10:00:01.200Z",
      type: "turn_context",
      payload: {
        turn_id: "turn-001",
        cwd: "/Users/test/git/large-project",
        model: "gpt-5.5",
      },
    }),
  );

  // User + assistant message pairs with XML-like environment_context tags
  let msgCount = 0;
  for (let i = 0; i < opts.messageCount; i++) {
    // User message with XML tags (like real sessions)
    lines.push(
      JSON.stringify({
        timestamp: new Date(
          Date.parse("2026-05-25T10:00:02.000Z") + i * 60_000,
        ).toISOString(),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: `<environment_context>\n  <cwd>/Users/test/git/large-project</cwd>\n</environment_context>\nUser prompt number ${i + 1}: ${"lorem ipsum ".repeat(20)}`,
            },
          ],
        },
      }),
    );
    msgCount++;

    // Assistant response
    lines.push(
      JSON.stringify({
        timestamp: new Date(
          Date.parse("2026-05-25T10:00:32.000Z") + i * 60_000,
        ).toISOString(),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: `Response ${i + 1}: ${"The quick brown fox jumps. ".repeat(30)}`,
            },
          ],
        },
      }),
    );
    msgCount++;

    // Sprinkle filler event_msg lines between turns (tool calls, etc.)
    for (let j = 0; j < (opts.fillerEvents ?? 3); j++) {
      lines.push(
        JSON.stringify({
          timestamp: new Date(
            Date.parse("2026-05-25T10:00:33.000Z") + i * 60_000 + j * 100,
          ).toISOString(),
          type: "event_msg",
          payload: {
            type: "tool_call",
            data: { tool: "shell", args: "ls -la ".repeat(50) },
          },
        }),
      );
    }
  }

  // Final turn_context (model might change mid-session)
  lines.push(
    JSON.stringify({
      timestamp: "2026-05-25T12:00:00.000Z",
      type: "turn_context",
      payload: {
        turn_id: "turn-final",
        cwd: "/Users/test/git/large-project",
        model: "gpt-5.5",
      },
    }),
  );

  // token_count event near the end
  lines.push(
    JSON.stringify({
      timestamp: "2026-05-25T12:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 200_000, output_tokens: 50_000 },
          last_token_usage: { input_tokens: 185_000, output_tokens: 3_000 },
          model_context_window: 258_400,
        },
      },
    }),
  );

  await writeFile(file, lines.join("\n") + "\n");
  return { path: file, expectedMessages: msgCount };
}

describe("Codex scan cache (memory regression)", () => {
  test("second call with same mtime returns cached result (no re-read)", async () => {
    clearCodexScanCache();
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "abc", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "yo" }],
          },
        }),
      ].join("\n"),
    );
    const { statSync } = await import("node:fs");
    const mt = statSync(file).mtimeMs;

    const count1 = await scanCodexMessageCount(file, mt);
    expect(count1).toBe(2);

    // Overwrite with different content but pass stale mtime — cache hit.
    await writeFile(
      file,
      JSON.stringify({
        type: "session_meta",
        payload: { id: "abc", cwd: "/proj" },
      }) + "\n",
    );
    const count2 = await scanCodexMessageCount(file, mt);
    expect(count2).toBe(2); // cached, not re-read
  });

  test("cache invalidates when mtime changes", async () => {
    clearCodexScanCache();
    const dir = await tempDir();
    const file = join(dir, "s.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "abc", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        }),
      ].join("\n"),
    );
    const { statSync } = await import("node:fs");
    const mt1 = statSync(file).mtimeMs;

    expect(await scanCodexMessageCount(file, mt1)).toBe(1);

    await new Promise((r) => setTimeout(r, 10));
    await writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: "abc", cwd: "/proj" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "hi" }],
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "yo" }],
          },
        }),
      ].join("\n"),
    );
    const mt2 = statSync(file).mtimeMs;
    expect(mt2).not.toBe(mt1);
    expect(await scanCodexMessageCount(file, mt2)).toBe(2);
  });

  test("large synthesized session: correct meta, usage, and message count", async () => {
    clearCodexScanCache();
    const dir = await tempDir();
    const { path: file, expectedMessages } = await synthesizeLargeCodexSession(
      dir,
      {
        messageCount: 200,
        fillerEvents: 5,
      },
    );

    const { statSync } = await import("node:fs");
    const st = statSync(file);
    // Verify the file is large enough to exercise the head+tail split.
    expect(st.size).toBeGreaterThan(64 * 1024);

    const mt = st.mtimeMs;
    const usage = await scanCodexTokenUsage(file, mt);
    expect(usage.lastInputTokens).toBe(185_000);
    expect(usage.modelContextWindow).toBe(258_400);
    expect(usage.model).toBe("gpt-5.5");

    const count = await scanCodexMessageCount(file, mt);
    expect(count).toBe(expectedMessages);
  });

  test("large session: session_meta with 20KB+ base_instructions parses correctly", async () => {
    clearCodexScanCache();
    const dir = await tempDir();
    const { path: file } = await synthesizeLargeCodexSession(dir, {
      messageCount: 250,
      fillerEvents: 8,
    });
    const { statSync } = await import("node:fs");

    // Scan through scanCodex to exercise the full pipeline including
    // readCodexSessionMeta → ensureCodexScanCached.
    const sessions = await scanCodex([dir]);
    // collectCodexSessionFiles only picks up .jsonl at depth 0 of `dir`.
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    const s = sessions.find((s) => s.sessionId === "synth-large-test");
    expect(s).toBeDefined();
    expect(s!.cwd).toBe(resolve("/Users/test/git/large-project"));
    expect(s!.model).toBe("gpt-5.5");
    expect(s!.contextTokens).toBe(185_000);
    expect(s!.contextTokensExact).toBe(true);
    expect(s!.messageCount).toBeUndefined();
  });
});


test("Codex discovery publishes cumulative token totals for sidebar metadata", async () => {
  const root = await tempDir("supergit-codex-sidebar-");
  await writeFile(join(root, "session.jsonl"), [
    { type: "session_meta", payload: { id: "sidebar", cwd: "/project" } },
    { type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 1000000, cached_input_tokens: 800000, output_tokens: 20000, total_tokens: 1020000 },
      last_token_usage: { input_tokens: 1000, output_tokens: 20, total_tokens: 1020 },
    } } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const sessions = await scanCodex([root]);
  expect(sessions[0]?.totalTokens).toBe(1020000);
});
