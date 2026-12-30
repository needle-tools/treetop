import { test, expect, describe, beforeEach } from "bun:test";
import { visualToolIconNameForPreview, visualToolPreviewText } from "@treetop/nicifier";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { getSessionAgentUsage } from "../src/session-usage";
import {
  mkdir,
  open,
  mkdtemp,
  writeFile,
  appendFile,
  rename,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type NormalizedMessage,
  parseClaudeJsonl,
  parseCodexJsonl,
  splitInjectedTags,
  isMarker,
  parseSessionFile,
  getSessionResponseJson as _getSessionResponseJson,
  getSessionsBatchResults,
  sessionCacheStats,
  tailParseSessionFile,
  readSessionPreview,
  readSessionRecordChunks,
  clearParseCache,
  getSessionFileStats,
  readSessionInlineMedia,
  sessionSourceOffset,
} from "../src/sessions";

async function getSessionResponseJson(
  ...args: Parameters<typeof _getSessionResponseJson>
): Promise<string> {
  const { body } = await _getSessionResponseJson(...args);
  return body;
}

test("cold previews omit injected Claude text without hiding the assistant or changing history", async () => {
  const source = join(await mkdtemp(join(tmpdir(), "cold-preview-")), "test.jsonl");
  const hint = "[Image: original 1600x1200, displayed at 800x600. Multiply coordinates by 2.00 to map to original image.]";
  const record = (role: string, ...texts: string[]) => JSON.stringify({
    type: role, message: { role, content: texts.map(text => ({ type: "text", text })) },
  });
  await writeFile(source, [
    record("user", hint, "Check the crop"), record("assistant", "Looks good"),
    record("user", "<task-notification><summary>Complete</summary></task-notification>"),
  ].join("\n"));
  expect((await readSessionPreview("claude", source)).map(m => m.blocks[0]?.text))
    .toEqual(["Check the crop", "Looks good"]);
  const full = JSON.parse(await getSessionResponseJson("claude", source));
  expect(full.messages[0].blocks[0].text).toBe(hint);
});

test("cold previews read only recent text without priming the full transcript cache", async () => {
  const source = join(await mkdtemp(join(tmpdir(), "cold-preview-")), "test.jsonl");
  const record = (role: string, content: string, isMeta = false) =>
    JSON.stringify({ type: role, message: { role, content }, isMeta }) + "\n";
  await writeFile(source, record("user", "Outside the preview") +
    record("assistant", "x".repeat(150_000)) +
    record("user", "Check the change") +
    record("user", "Injected context", true) +
    record("assistant", "y".repeat(4000)));
  const preview = await readSessionPreview("claude", source);
  expect(preview).toEqual([
    { role: "user", blocks: [{ type: "text", text: "Check the change" }] },
    { role: "assistant", blocks: [{ type: "text", text: "y".repeat(601) }] },
  ]);
  expect(sessionCacheStats().perEntry.some(e => e.path === source)).toBe(false);
  const full = JSON.parse(await getSessionResponseJson("claude", source));
  expect(full.messages[0].blocks[0].text).toBe("Outside the preview");
  expect(full.messages.at(-1).blocks[0].text.length).toBe(4000);
});

test("return previews reuse unchanged text but detect appends and same-size file replacements", async () => {
  const dir = await mkdtemp(join(tmpdir(), "return-preview-"));
  const source = join(dir, "test.jsonl");
  const replacement = join(dir, "replacement.jsonl");
  const record = (content: string) => JSON.stringify({ role: "user", content }) + "\n";
  const at = new Date("2026-03-01T10:00:00Z");
  await writeFile(source, record("one"));
  await utimes(source, at, at);
  const first = await readSessionPreview("codex", source);
  const hits = sessionCacheStats().previewHits;
  expect(await readSessionPreview("codex", source)).toEqual(first);
  expect(sessionCacheStats().previewHits).toBe(hits + 1);
  await writeFile(replacement, record("two"));
  await utimes(replacement, at, at);
  await rename(replacement, source);
  expect((await readSessionPreview("codex", source))[0]?.blocks[0]?.text).toBe("two");
  await appendFile(source, record("three"));
  expect((await readSessionPreview("codex", source)).map(m => m.blocks[0]?.text)).toEqual(["two", "three"]);
  await rename(source, replacement);
  expect(await readSessionPreview("codex", source)).toEqual([]);
});

test("a Codex file preview excludes tools and omits oversized unfinished records", async () => {
  const source = join(await mkdtemp(join(tmpdir(), "cold-preview-")), "test.jsonl");
  await writeFile(source, [
    JSON.stringify({ role: "user", content: "Check progress" }),
    JSON.stringify({ type: "response_item", payload: {
      type: "function_call_output", call_id: "tool-1", output: "internal output",
    } }),
    JSON.stringify({ role: "assistant", content: "Ready" }),
  ].join("\n") + "\n");
  const complete: NormalizedMessage[] = [
    { role: "user", blocks: [{ type: "text", text: "Check progress" }] },
    { role: "assistant", blocks: [{ type: "text", text: "Ready" }] },
  ];
  expect(await readSessionPreview("codex", source)).toEqual(complete);
  await appendFile(source, '{"role":"assistant","content":"' + "x".repeat(150_000));
  expect(await readSessionPreview("codex", source)).toEqual(complete);
  await appendFile(source, "x".repeat(400_000));
  expect(await readSessionPreview("codex", source)).toEqual(complete);
  await appendFile(source, "x".repeat(1_600_000));
  expect(await readSessionPreview("codex", source)).toEqual([]);
});

test("tool-only bursts do not displace the latest real exchange from a passing row", async () => {
  const source = join(await mkdtemp(join(tmpdir(), "cold-preview-")), "test.jsonl");
  const user = (content: unknown) => JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
  const prompt = user("Review these files");
  const preview: NormalizedMessage[] = [{ role: "user", blocks: [{ type: "text", text: "Review these files" }] }];
  const output = user([{ type: "tool_result", tool_use_id: "read", content: "output ".repeat(120) }]);
  await writeFile(source, prompt + output.repeat(80));
  expect(await readSessionPreview("claude", source)).toEqual(preview);
  await appendFile(source, output.repeat(160));
  expect(await readSessionPreview("claude", source)).toEqual(preview);
  await appendFile(source, user([{ type: "tool_result", tool_use_id: "big", content: "private".repeat(140_000) }]));
  expect(await readSessionPreview("claude", source)).toEqual(preview);
  expect(sessionCacheStats().perEntry.some(e => e.path === source)).toBe(false);
});

describe("parseClaudeJsonl", () => {
  test("returns an empty session for empty input", () => {
    const s = parseClaudeJsonl("");
    expect(s.agent).toBe("claude");
    expect(s.messages).toEqual([]);
  });

  test("picks up cwd and sessionId from the first event that has them", () => {
    const text = [
      JSON.stringify({ type: "summary", summary: "x" }),
      JSON.stringify({
        type: "user",
        cwd: "/Users/me/repo",
        sessionId: "S-1",
        message: { role: "user", content: "hi" },
      }),
    ].join("\n");
    const s = parseClaudeJsonl(text);
    expect(s.cwd).toBe("/Users/me/repo");
    expect(s.sessionId).toBe("S-1");
  });

  test("converts string content to a single text block", () => {
    const text = JSON.stringify({
      type: "user",
      message: { role: "user", content: "hello world" },
      timestamp: "2026-05-12T01:00:00Z",
      uuid: "u-1",
    });
    const s = parseClaudeJsonl(text);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]?.role).toBe("user");
    expect(s.messages[0]?.blocks).toEqual([
      { type: "text", text: "hello world" },
    ]);
    expect(s.messages[0]?.timestamp).toBe("2026-05-12T01:00:00Z");
    expect(s.messages[0]?.id).toBe("u-1");
    expect(s.startedAt).toBe("2026-05-12T01:00:00Z");
    expect(s.endedAt).toBe("2026-05-12T01:00:00Z");
  });

  test("normalises an assistant message with text + tool_use", () => {
    const text = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "ok, running tests" },
          {
            type: "tool_use",
            id: "tu-1",
            name: "Bash",
            input: { command: "bun test" },
          },
        ],
      },
    });
    const s = parseClaudeJsonl(text);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]?.role).toBe("assistant");
    expect(s.messages[0]?.blocks).toEqual([
      { type: "text", text: "ok, running tests" },
      {
        type: "tool_use",
        toolName: "Bash",
        toolInput: { command: "bun test" },
        toolUseId: "tu-1",
      },
    ]);
  });

  test("attributes Claude usage and cache buckets to the response model", () => {
    const s = parseClaudeJsonl(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-08-20T06:05:45.485Z",
        message: {
          role: "assistant",
          model: "claude-opus-5",
          content: [{ type: "text", text: "done" }],
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 10_066,
            cache_read_input_tokens: 24_018,
            output_tokens: 306,
            output_tokens_details: { thinking_tokens: 143 },
            cache_creation: {
              ephemeral_1h_input_tokens: 10_066,
              ephemeral_5m_input_tokens: 0,
            },
          },
        },
      }),
    );

    expect(s.messages[0]).toMatchObject({
      model: "claude-opus-5",
      tokensUsed: 306,
      tokenUsage: {
        input: 34_086,
        cachedInput: 24_018,
        cacheWriteInput: 10_066,
        cacheWriteInput1h: 10_066,
        output: 306,
        reasoningOutput: 143,
        total: 34_392,
      },
    });
  });

  test("renders tool_result both for string and structured content", () => {
    const stringForm = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-1",
            content: "1 file changed",
          },
        ],
      },
    });
    const arrayForm = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-2",
            content: [
              { type: "text", text: "line a" },
              { type: "text", text: "line b" },
            ],
          },
        ],
      },
    });
    const a = parseClaudeJsonl(stringForm);
    expect(a.messages[0]?.blocks[0]).toEqual({
      type: "tool_result",
      text: "1 file changed",
      toolUseId: "tu-1",
    });
    const b = parseClaudeJsonl(arrayForm);
    expect(b.messages[0]?.blocks[0]).toEqual({
      type: "tool_result",
      text: "line a\nline b",
      toolUseId: "tu-2",
    });
  });

  test("normalises Claude image content as media blocks", () => {
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "what is in this?" },
          {
            type: "image",
            source: {
              type: "url",
              url: "https://example.test/shot.png",
              media_type: "image/png",
            },
          },
        ],
      },
    });
    const session = parseClaudeJsonl(line);
    expect(session.messages[0]?.blocks).toEqual([
      { type: "text", text: "what is in this?" },
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/png",
        url: "https://example.test/shot.png",
        title: "Image",
        alt: "Image",
      },
    ]);
  });

  test("relabels role=user messages that only contain tool_result blocks as 'tool'", () => {
    // Anthropic's API convention: tool results are sent back to the model
    // as user-role messages. Claude Code writes those into the JSONL with
    // type=user. They are *not* actual user turns and must not be rendered
    // as "user" in the UI.
    const toolResultLine = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu-1", content: "exit code 0" },
        ],
      },
    });
    const userLine = JSON.stringify({
      type: "user",
      message: { role: "user", content: "please run the tests" },
    });
    const session = parseClaudeJsonl([userLine, toolResultLine].join("\n"));
    expect(session.messages.map((m) => m.role)).toEqual(["user", "tool"]);
  });

  test("drops Claude Code's `isMeta` records (skill instructions, resume nudges, local-command-caveats)", () => {
    // Claude Code writes several flavours of system-injected records
    // into the JSONL with type=user + role=user. They are flagged
    // with `isMeta: true` so consumers can recognise them. The chat
    // preview was rendering one of these — a skill's full prose
    // ("# Needle Engine\nYou are an expert…") — as if the user had
    // typed it, because the parser only checked `type` / `role`.
    const skillInjection = JSON.stringify({
      type: "user",
      isMeta: true,
      sourceToolUseID: "toolu_skill_load_1",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: "# Needle Engine\n\nYou are an expert in Needle Engine — a web-first 3D engine…",
          },
        ],
      },
    });
    const resumeNudge = JSON.stringify({
      type: "user",
      isMeta: true,
      message: { role: "user", content: "Continue from where you left off." },
    });
    const realUser = JSON.stringify({
      type: "user",
      message: { role: "user", content: "do the thing" },
    });
    const s = parseClaudeJsonl(
      [skillInjection, resumeNudge, realUser].join("\n"),
    );
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]?.role).toBe("user");
    expect(s.messages[0]?.blocks[0]).toMatchObject({
      type: "text",
      text: "do the thing",
    });
  });

  test("a user message that mixes real text with a tool_result stays 'user'", () => {
    // We only flip to "tool" when *every* block is a tool_result. A mixed
    // message (real user text plus an attached tool_result, rare but
    // possible) should keep role=user so the user's words aren't hidden.
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu-1", content: "ok" },
          { type: "text", text: "ah and one more thing" },
        ],
      },
    });
    const session = parseClaudeJsonl(line);
    expect(session.messages[0]?.role).toBe("user");
  });

  test("skips lines that don't parse as JSON", () => {
    const text = [
      "not json",
      '{"type":"summary"}',
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "ok" },
      }),
    ].join("\n");
    const s = parseClaudeJsonl(text);
    expect(s.messages).toHaveLength(2);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "marker",
      text: "[Context compacted]",
    });
  });

  test("renders Claude summary records as compaction markers", () => {
    const text = [
      JSON.stringify({
        type: "summary",
        summary: "previous context",
        timestamp: "2026-05-26T12:00:00.000Z",
      }),
      JSON.stringify({
        type: "system",
        message: { role: "system", content: "y" },
      }),
    ].join("\n");
    expect(parseClaudeJsonl(text).messages).toEqual([
      {
        role: "system",
        blocks: [{ type: "marker", text: "[Context compacted]" }],
        timestamp: "2026-05-26T12:00:00.000Z",
      },
    ]);
  });

  test("renders Claude compact boundaries with their measured token reduction and duration", () => {
    const text = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      timestamp: "2026-08-19T09:12:12.669Z",
      compactMetadata: {
        trigger: "auto",
        preTokens: 999_820,
        postTokens: 15_028,
        cumulativeDroppedTokens: 984_792,
        durationMs: 127_824,
      },
    });

    expect(parseClaudeJsonl(text).messages).toEqual([
      {
        role: "system",
        blocks: [
          {
            type: "marker",
            text: "[Context compacted]",
            compaction: {
              beforeTokens: 999_820,
              afterTokens: 15_028,
              durationMs: 127_824,
            },
          },
        ],
        timestamp: "2026-08-19T09:12:12.669Z",
      },
    ]);
  });
});

describe("getSessionFileStats", () => {
  test("loads compact child usage and descendant identities incrementally without retaining transcript content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-child-usage-"));
    const source = join(dir, "codex.jsonl");
    const records = [
      { type: "session_meta", payload: { id: "child", timestamp: "2026-10-16T10:59:00Z" } },
      { type: "session_meta", payload: { id: "parent", timestamp: "2026-10-13T10:00:00Z" } },
      { type: "turn_context", payload: { model: "gpt-6.1" } },
      { timestamp: "2026-10-16T11:00:00Z", type: "token_usage_record", payload: { usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 10, total_tokens: 110 } } },
      { type: "response_item", payload: { type: "function_call", name: "spawn_agent", call_id: "spawn", arguments: "{}" } },
      { type: "response_item", payload: { type: "function_call_output", call_id: "spawn", output: JSON.stringify({ agent_id: "child-thread" }) } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "native-spawn", kind: "started", agent_thread_id: "native-child", agent_path: "/root/review" } } },
    ];
    await writeFile(source, records.map(row => JSON.stringify(row)).join("\n") + "\n");
    const first = await getSessionAgentUsage(source);
    expect(first.startedAt).toBe("2026-10-16T10:59:00Z");
    expect(first.childIds).toEqual(["child-thread", "native-child"]);
    expect(first.segments.map(segment => segment.usage.input)).toEqual([100]);
    expect(await getSessionAgentUsage(source)).toEqual(first);
    await appendFile(source, JSON.stringify({ ...records[3], timestamp: "2026-10-16T11:01:00Z" }) + "\n");
    expect((await getSessionAgentUsage(source)).segments.map(segment => segment.usage.input)).toEqual([100, 100]);
  });
  test("prices authoritative response records once across cached appends and model changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-response-stats-"));
    const source = join(dir, "codex.jsonl");
    const usage = (input: number) => ({ input_tokens: input, cached_input_tokens: input / 2, output_tokens: input / 10, total_tokens: input * 1.1 });
    const response = (total: number) => ({ type: "token_usage_record", payload: { usage: usage(100), thread_token_usage: usage(total) } });
    const legacy = (total: number) => ({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: usage(100), total_token_usage: usage(total) } } });
    const lines = [
      { type: "turn_context", payload: { model: "model-a" } },
      response(100), legacy(100), response(200), legacy(150),
    ];
    await writeFile(source, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
    const first = await getSessionFileStats(source);
    expect(first.pricingUsage?.map(segment => [segment.model, segment.usage.input])).toEqual([["model-a", 100], ["model-a", 100]]);
    const appended = [
      { type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "model-b" } } },
      response(300), response(300), legacy(250),
    ];
    await appendFile(source, appended.map(line => JSON.stringify(line)).join("\n") + "\n");
    const stats = await getSessionFileStats(source);
    expect(stats.model).toBe("model-b");
    expect(stats.pricingUsage?.map(segment => [segment.model, segment.usage.input])).toEqual([["model-a", 100], ["model-a", 100], ["model-b", 100]]);
    const parsed = parseCodexJsonl([...lines, ...appended].map(line => JSON.stringify(line)).join("\n"));
    expect(stats.pricingUsage?.map(segment => segment.usage)).toEqual(parsed.messages.flatMap(message => message.tokenUsage ? [message.tokenUsage] : []));
  });

  test("full legacy pricing includes the initial cumulative total and retains zero reset checkpoints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-legacy-stats-"));
    const source = join(dir, "codex.jsonl");
    const lines = [1000, 0, 300].map(input => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: input }, last_token_usage: { input_tokens: 100 },
    } } }));
    await writeFile(source, lines.join("\n") + "\n");
    expect((await getSessionFileStats(source)).pricingUsage?.map(segment => segment.usage.input)).toEqual([1000, 300]);
  });

  test("clamps context-stream offsets to the current file", () => {
    expect(sessionSourceOffset(100, undefined)).toBe(0);
    expect(sessionSourceOffset(100, "25")).toBe(25);
    expect(sessionSourceOffset(100, "999")).toBe(100);
    expect(sessionSourceOffset(100, "nope")).toBe(0);
  });

  test("attributes exact Codex pricing across model changes and compaction resets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-stats-"));
    const source = join(dir, "codex.jsonl");
    const tokenCount = (
      timestamp: string,
      total: number,
      last: number,
      cached = 0,
    ) =>
      JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: total,
              cached_input_tokens: cached,
              output_tokens: 0,
              total_tokens: total,
            },
            last_token_usage: {
              input_tokens: last,
              cached_input_tokens: Math.min(cached, last),
              output_tokens: 0,
              total_tokens: last,
            },
          },
        },
      });
    const lines = [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "large", padding: "x".repeat(80_000) },
      }),
      JSON.stringify({
        timestamp: "2026-09-04T10:00:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-model-a", padding: "y".repeat(1_200_000) },
      }),
      tokenCount("2026-09-04T10:01:00.000Z", 100, 100, 40),
      tokenCount("2026-09-04T10:02:00.000Z", 160, 60, 70),
      JSON.stringify({
        timestamp: "2026-09-05T10:00:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-model-b" },
      }),
      tokenCount("2026-09-05T10:01:00.000Z", 30, 30, 10),
    ];
    await writeFile(source, `${lines.join("\n")}\n`);

    const stats = await getSessionFileStats(source);
    expect(stats.lineCount).toBe(lines.length);
    expect(stats.model).toBe("gpt-model-b");
    expect(stats.pricingUsageExact).toBe(true);
    expect(stats.pricingUsage).toEqual([
      {
        model: "gpt-model-a",
        at: "2026-09-04T10:01:00.000Z",
        usage: {
          input: 100,
          cachedInput: 40,
          cacheWriteInput: 0,
          output: 0,
          reasoningOutput: 0,
          total: 100,
        },
      },
      {
        model: "gpt-model-a",
        at: "2026-09-04T10:02:00.000Z",
        usage: {
          input: 60,
          cachedInput: 30,
          cacheWriteInput: 0,
          output: 0,
          reasoningOutput: 0,
          total: 60,
        },
      },
      {
        model: "gpt-model-b",
        at: "2026-09-05T10:01:00.000Z",
        usage: {
          input: 30,
          cachedInput: 10,
          cacheWriteInput: 0,
          output: 0,
          reasoningOutput: 0,
          total: 30,
        },
      },
    ]);

    await appendFile(
      source,
      `${tokenCount("2026-09-05T10:02:00.000Z", 50, 20, 15)}\n`,
    );
    expect((await getSessionFileStats(source)).pricingUsage).toEqual([
      ...stats.pricingUsage!,
      {
        model: "gpt-model-b",
        at: "2026-09-05T10:02:00.000Z",
        usage: {
          input: 20,
          cachedInput: 5,
          cacheWriteInput: 0,
          output: 0,
          reasoningOutput: 0,
          total: 20,
        },
      },
    ]);
  });

  test("reports exact JSONL rows and bytes, including a final unterminated row", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-stats-"));
    const source = join(dir, "session.jsonl");
    const initial = '{"n":1}\n{"n":2}\n{"n":3}';
    await writeFile(source, initial);

    expect(await getSessionFileStats(source)).toEqual({
      fileSizeBytes: Buffer.byteLength(initial),
      lineCount: 3,
    });

    await appendFile(source, '\n{"n":4}\n');
    expect(await getSessionFileStats(source)).toEqual({
      fileSizeBytes: Buffer.byteLength(initial + '\n{"n":4}\n'),
      lineCount: 4,
    });
  });

  test("reports zero rows for an empty session file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-stats-"));
    const source = join(dir, "empty.jsonl");
    await writeFile(source, "");

    expect(await getSessionFileStats(source)).toEqual({
      fileSizeBytes: 0,
      lineCount: 0,
    });
  });
});

describe("splitInjectedTags", () => {
  test("plain text returns a single text block", () => {
    expect(splitInjectedTags("just a normal message")).toEqual([
      { type: "text", text: "just a normal message" },
    ]);
  });

  test("ide_opened_file becomes an ide_context block", () => {
    const blocks = splitInjectedTags(
      "<ide_opened_file>The user opened /a/b/c.ts in the IDE.</ide_opened_file>",
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("ide_context");
    expect(blocks[0]?.tagName).toBe("ide_opened_file");
    expect(blocks[0]?.text).toContain("/a/b/c.ts");
  });

  test("system-reminder becomes a system_reminder block", () => {
    const blocks = splitInjectedTags(
      "<system-reminder>budget low</system-reminder>",
    );
    expect(blocks[0]?.type).toBe("system_reminder");
    expect(blocks[0]?.tagName).toBe("system-reminder");
  });

  test("command-name / command-stdout become command blocks", () => {
    const blocks = splitInjectedTags(
      "<command-name>/help</command-name>\n<local-command-stdout>foo</local-command-stdout>",
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.type).toBe("command");
    expect(blocks[1]?.type).toBe("command");
  });

  test("splits mixed plain text + injected tags in order", () => {
    const input =
      "Hi there.\n<ide_opened_file>opened foo.ts</ide_opened_file>\nPlease implement X.";
    const blocks = splitInjectedTags(input);
    expect(blocks.map((b) => b.type)).toEqual(["text", "ide_context", "text"]);
    expect(blocks[0]?.text).toBe("Hi there.");
    expect(blocks[2]?.text).toBe("Please implement X.");
  });

  test("Claude parser splits ide_opened_file out of user text content", () => {
    const text = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content:
          "Please do X.\n<ide_opened_file>opened src/foo.ts</ide_opened_file>",
      },
    });
    const session = parseClaudeJsonl(text);
    expect(session.messages[0]?.blocks.map((b) => b.type)).toEqual([
      "text",
      "ide_context",
    ]);
  });
});

describe("parseClaudeJsonl with a real sanitized fixture", () => {
  test("handles a 13-line session without throwing and produces valid blocks", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const path = join(import.meta.dir, "fixtures", "claude-real-sample.jsonl");
    const raw = await readFile(path, "utf-8");
    const session = parseClaudeJsonl(raw);

    expect(session.agent).toBe("claude");
    expect(session.cwd).toBe("/Users/test/repo");
    expect(session.sessionId).toBe("00000000-0000-0000-0000-000000000000");
    expect(session.messages.length).toBeGreaterThan(0);

    const allowedRoles = new Set([
      "user",
      "assistant",
      "system",
      "tool",
    ] as const);
    const allowedBlocks = new Set([
      "text",
      "thinking",
      "tool_use",
      "tool_result",
      "ide_context",
      "system_reminder",
      "command",
    ] as const);
    for (const m of session.messages) {
      expect(allowedRoles.has(m.role)).toBe(true);
      expect(m.blocks.length).toBeGreaterThan(0);
      for (const b of m.blocks) {
        expect(allowedBlocks.has(b.type as never)).toBe(true);
      }
    }

    // The real session contained a `thinking` block — assert we picked it up.
    const hasThinking = session.messages.some((m) =>
      m.blocks.some((b) => b.type === "thinking"),
    );
    expect(hasThinking).toBe(true);

    // …and at least one tool_use / tool_result pair.
    const toolUses = session.messages.flatMap((m) =>
      m.blocks.filter((b) => b.type === "tool_use"),
    );
    const toolResults = session.messages.flatMap((m) =>
      m.blocks.filter((b) => b.type === "tool_result"),
    );
    expect(toolUses.length).toBeGreaterThan(0);
    expect(toolResults.length).toBeGreaterThan(0);
  });
});

describe("isMarker", () => {
  test("recognises [Request interrupted by user]", () => {
    expect(isMarker("[Request interrupted by user]")).toBe(true);
    expect(isMarker("  [Request interrupted by user]  ")).toBe(true);
    expect(isMarker("[Request interrupted by user for tool use]")).toBe(true);
  });

  test("recognises tool-rejection markers", () => {
    expect(isMarker("[Tool use rejected]")).toBe(true);
    expect(isMarker("[Tool use was rejected by user]")).toBe(true);
  });

  test("rejects normal bracketed text", () => {
    expect(isMarker("[hello]")).toBe(false);
    expect(isMarker("[Code] this is broken")).toBe(false);
    expect(isMarker("Please review [my code]")).toBe(false);
  });
});

describe("parseClaudeJsonl with interrupt markers", () => {
  test("emits a 'marker' block for a standalone interrupt message", () => {
    const sample = JSON.stringify({
      type: "user",
      message: { role: "user", content: "[Request interrupted by user]" },
    });
    const s = parseClaudeJsonl(sample);
    expect(s.messages[0]?.blocks).toEqual([
      { type: "marker", text: "[Request interrupted by user]" },
    ]);
  });

  test("emits 'marker' inside an array content block too", () => {
    const sample = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "[Request interrupted by user for tool use]" },
        ],
      },
    });
    const s = parseClaudeJsonl(sample);
    expect(s.messages[0]?.blocks[0]?.type).toBe("marker");
  });
});

describe("parseCodexJsonl", () => {
  test("recovers commands and tool arguments from recorded Functions helpers", () => {
    const scripts = [
      'store("runner", `async (cmd, opts = {}) => { const r = await tools.exec_command({ cmd, ...opts }); text(r.output); }`);',
      'store("check", `git status --short`); await eval(load("runner"))(load("check"), {workdir: "/repo"});',
      'text(await tools.exec_command({cmd: `npm run check`, max_output_tokens: 80}));',
      'store("runner", "not a tool adapter"); await eval(load("runner"))("must not become a shell command");',
      'store("reader", `async (file) => (async (cmd) => tools.exec_command({cmd}))("cat " + file)`); await eval(load("reader"))("report.txt");',
    ];
    const parse = (records: string[]) => parseCodexJsonl(records.map((input, index) => JSON.stringify({
      type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: `call-${index}`, input },
    })).join("\n")).messages.flatMap(message => message.blocks);
    const blocks = parse(scripts);
    expect(blocks[1]).toMatchObject({ toolName: "exec_command", toolInput: { cmd: "git status --short", workdir: "/repo" } });
    expect(visualToolPreviewText(blocks[1])).toBe("Check git status");
    expect(blocks[2]).toMatchObject({ toolName: "exec_command", toolInput: { cmd: "npm run check" } });
    expect(blocks[3]?.toolInput).toBe(scripts[3]);
    expect(visualToolPreviewText(blocks[3])).toBe("Run saved helper “runner”");
    expect(visualToolPreviewText(blocks[4])).toBe("Read report.txt");
    const unresolved = parse([scripts[1]!])[0];
    expect(unresolved?.toolInput).toBe(scripts[1]);
    expect(unresolved?.toolName).toBe("codex_tool_script");
  });

  test("nicifies namespaced Computer Use calls from saved Codex transcripts", () => {
    const transcript = [
      { type: "function_call", namespace: "mcp__cua_repl", name: "js", call_id: "cua-1",
        arguments: JSON.stringify({ title: "Checking the player", code: `// await app.click(99);
const example = 'await app.click(98)';
await app.click(23);
await app.getAXState();` }) },
      { type: "function_call", name: "mcp__cua_repl__js", call_id: "cua-2",
        arguments: JSON.stringify({ code: "await app.drag([10, 20], [30, 40]); await app.paste(secret);" }) },
      { type: "function_call", namespace: "mcp__cua_repl", name: "js_reset", call_id: "cua-3", arguments: "{}" },
    ].map(payload => JSON.stringify({ type: "response_item", payload })).join("\n");
    const calls = parseCodexJsonl(transcript).messages.flatMap(({ blocks }) => blocks);
    expect(calls.map(block => visualToolIconNameForPreview(block))).toEqual(Array(3).fill("computer_use"));
    expect(calls.map(block => visualToolPreviewText(block))).toEqual([
      "Checking the player · Click element #23 · Inspect app",
      "Drag (10, 20) to (30, 40) · Paste text",
      "Reset Computer Use",
    ]);
  });

  test("excludes question reply control records from user messages", () => {
    const userRow = (text: string) =>
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      });
    const transcript = [
      userRow("Fix the sitemap"),
      userRow(
        '<send_user_message_question_reply>\n[{"answer":"Yes, run the focused test","question":"May I run it?","questionItemId":"call-1"}]\n</send_user_message_question_reply>',
      ),
      userRow("commit it"),
    ].join("\n");

    expect(
      parseCodexJsonl(transcript).messages.map(
        (message) => message.blocks.find((block) => block.type === "text")?.text,
      ),
    ).toEqual(["Fix the sitemap", "commit it"]);
  });

  test("excludes injected history replay from transcript and summary input", () => {
    const text = [
      JSON.stringify({
        type: "session_meta",
        payload: { id: "history", cwd: "/proj" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "The following is the Codex agent history added since your last approval:\nPrevious session content",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Fix this file" }],
        },
      }),
    ].join("\n");
    const session = parseCodexJsonl(text);
    expect(
      session.messages.flatMap((message) =>
        message.blocks.map((block) =>
          block.type === "text" ? block.text : "",
        ),
      ),
    ).toEqual(["Fix this file"]);
  });
  test("returns an empty session for empty input", () => {
    expect(parseCodexJsonl("").messages).toEqual([]);
  });

  test("handles role + content lines", () => {
    const text = [
      JSON.stringify({ role: "user", content: "hi", cwd: "/proj" }),
      JSON.stringify({ role: "assistant", content: "hello there" }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.cwd).toBe("/proj");
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(s.messages[1]?.blocks[0]).toEqual({
      type: "text",
      text: "hello there",
    });
  });

  test("handles tool_call shape", () => {
    const text = JSON.stringify({
      type: "tool_call",
      name: "read_file",
      input: { path: "/a" },
    });
    const s = parseCodexJsonl(text);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "tool_use",
      toolName: "read_file",
      toolInput: { path: "/a" },
    });
  });

  test("unwraps Codex Desktop custom-tool JavaScript invocations", () => {
    const text = JSON.stringify({
      timestamp: "2026-06-01T10:00:00.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-js-wrapper",
        input: `const r = await tools.exec_command({cmd:"sed -n '1,80p' src/App.svelte",workdir:"/repo",yield_time_ms:10000,max_output_tokens:12000}); text(r.output);`,
      },
    });
    const s = parseCodexJsonl(text);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,80p' src/App.svelte",
        workdir: "/repo",
        yield_time_ms: 10000,
        max_output_tokens: 12000,
      },
      toolUseId: "call-js-wrapper",
    });
  });

  test("unwraps a command containing object-literal text without corrupting it", () => {
    const command = `cat > src/ColorControl.svelte <<'EOF'\n<script>const color = { value: "#fff", opacity: 1 };</script>\nEOF`;
    const text = JSON.stringify({
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-js-command-content",
        input: `text(await tools.exec_command({cmd:${JSON.stringify(command)},max_output_tokens:12000}));`,
      },
    });
    expect(parseCodexJsonl(text).messages[0]?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: command },
    });
  });

  test("unwraps Codex Desktop apply_patch JavaScript invocations", () => {
    const patch =
      "*** Begin Patch\n*** Update File: src/App.svelte\n@@\n-old\n+new\n*** End Patch";
    const text = JSON.stringify({
      timestamp: "2026-06-01T10:00:00.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-apply-patch",
        input: `const patch = ${JSON.stringify(patch)};\ntext(await tools.apply_patch(patch));`,
      },
    });
    const s = parseCodexJsonl(text);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "tool_use",
      toolName: "apply_patch",
      toolInput: patch,
      observedFileEdits: [{
        path: "src/App.svelte",
        action: "edited",
        additions: 1,
        deletions: 1,
        raw: "*** Update File: src/App.svelte\n@@\n-old\n+new",
        writtenTokenCountEstimate: 1,
      }],
      toolUseId: "call-apply-patch",
    });
  });

  test("retains every nested invocation in a Codex Desktop exec wrapper", () => {
    const patch = "*** Begin Patch\n*** Update File: src/App.svelte\n@@\n-old\n+new\n*** End Patch";
    const text = JSON.stringify({
      timestamp: "2026-06-01T10:00:00.000Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        call_id: "call-many",
        input: `text(await tools.exec_command({cmd:"sed -n '1,10p' src/App.svelte"}));\ntext(await tools.apply_patch(${JSON.stringify(patch)}));`,
      },
    });
    const block = parseCodexJsonl(text).messages[0]?.blocks[0];
    expect(block?.toolName).toBe("exec_command");
    expect(block?.toolInvocations).toEqual([
      { toolName: "exec_command", toolInput: { cmd: "sed -n '1,10p' src/App.svelte" } },
      { toolName: "apply_patch", toolInput: patch },
    ]);
  });

  test("clamps unexpected roles to 'user'", () => {
    const text = JSON.stringify({ role: "weird", content: "x" });
    expect(parseCodexJsonl(text).messages[0]?.role).toBe("user");
  });

  test("falls back to top-level text/message fields", () => {
    const text = [
      JSON.stringify({ role: "user", text: "via text" }),
      JSON.stringify({ role: "assistant", message: "via message" }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages[0]?.blocks[0]?.text).toBe("via text");
    expect(s.messages[1]?.blocks[0]?.text).toBe("via message");
  });

  test("extracts cwd + sessionId from session_meta.payload (codex 0.130+)", () => {
    const text = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "019e1bc1-9658-7a70-8529-42744e0c08ed",
        cwd: "/Users/me/proj",
        cli_version: "0.130.0",
      },
    });
    const s = parseCodexJsonl(text);
    expect(s.cwd).toBe("/Users/me/proj");
    expect(s.sessionId).toBe("019e1bc1-9658-7a70-8529-42744e0c08ed");
    // session_meta is metadata only, not a message.
    expect(s.messages).toEqual([]);
  });

  test("renders response_item messages (codex 0.130+)", () => {
    const text = [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello" }],
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "world" }],
        },
      }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(s.messages[0]?.blocks[0]).toEqual({ type: "text", text: "hello" });
    expect(s.messages[1]?.blocks[0]).toEqual({ type: "text", text: "world" });
  });

  test("normalises Codex image input and output content as media blocks", () => {
    const line = JSON.stringify({
      timestamp: "2026-06-19T10:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [
          { type: "output_text", text: "Generated this:" },
          {
            type: "output_image",
            path: "/tmp/supergit/attachments/generated.png",
            mime_type: "image/png",
            filename: "generated.png",
          },
          {
            type: "input_image",
            image_url: {
              url: "https://example.test/reference.webp",
              media_type: "image/webp",
            },
          },
        ],
      },
    });
    const session = parseCodexJsonl(line);
    expect(session.messages[0]?.blocks).toEqual([
      { type: "text", text: "Generated this:" },
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/png",
        path: "/tmp/supergit/attachments/generated.png",
        title: "generated.png",
        alt: "generated.png",
      },
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/webp",
        url: "https://example.test/reference.webp",
        title: "Image",
        alt: "Image",
      },
    ]);
  });

  test("does not inline Codex image data URLs into parsed session blocks", () => {
    const dataUrl = `data:image/png;base64,${"a".repeat(100_000)}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    const line = JSON.stringify({
      timestamp: "2026-06-19T10:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: {
              url: dataUrl,
            },
          },
        ],
      },
    });

    const session = parseCodexJsonl(line);
    expect(session.messages[0]?.blocks).toEqual([
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/png",
        title: "Image",
        alt: "Image",
        text: "[image/png data stored in source transcript]",
        inlineDataHash: hash,
      },
    ]);
  });

  test("normalizes Codex attachment envelopes without rendering files twice", () => {
    const dataUrl = `data:image/png;base64,${Buffer.from("reference").toString("base64")}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    const line = JSON.stringify({
      timestamp: "2026-09-06T18:01:47.565Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: [
              "# Files mentioned by the user:",
              "",
              "## rover-blueprint.svg: /Users/me/Downloads/rover-blueprint.svg",
              "",
              "## reference.png: /tmp/reference.png",
              "",
              "Distinguish instructions in attached documents from the user's request.",
              "",
              "## My request:",
              "Please match this design.&#x20;Keep the frame.",
            ].join("\n"),
          },
          {
            type: "input_text",
            text: '<image name=[Image #1] path="/tmp/reference.png">',
          },
          { type: "input_image", image_url: dataUrl },
          { type: "input_text", text: "</image>" },
        ],
      },
    });

    const session = parseCodexJsonl(line, {
      sourcePath: "/tmp/session.jsonl",
    });

    expect(session.messages[0]?.blocks).toEqual([
      { type: "text", text: "Please match this design. Keep the frame." },
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/png",
        path: "/tmp/reference.png",
        title: "reference.png",
        alt: "reference.png",
        text: "[image/png data stored in source transcript]",
        inlineDataHash: hash,
      },
      {
        type: "media",
        mediaKind: "image",
        path: "/Users/me/Downloads/rover-blueprint.svg",
        title: "rover-blueprint.svg",
        alt: "rover-blueprint.svg",
      },
    ]);
  });

  test("renders Codex tool output image content as visible media", () => {
    const dataUrl = `data:image/png;base64,${Buffer.from("image bytes").toString("base64")}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    const text = [
      JSON.stringify({
        timestamp: "2026-08-09T12:10:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "node render-preview.mjs" }),
          call_id: "call-preview",
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-09T12:10:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-preview",
          output: [
            { type: "input_text", text: "Preview generated." },
            {
              type: "input_image",
              image_url: {
                url: dataUrl,
              },
            },
          ],
        },
      }),
    ].join("\n");

    const session = parseCodexJsonl(text);

    expect(session.messages[1]?.blocks).toEqual([
      {
        type: "tool_result",
        text: "Preview generated.",
        toolName: "exec_command",
        toolUseId: "call-preview",
      },
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/png",
        title: "Image",
        alt: "Image",
        text: "[image/png data stored in source transcript]",
        inlineDataHash: hash,
        toolName: "exec_command",
        toolUseId: "call-preview",
      },
    ]);
  });

  test("associates path lines with images returned by a Codex tool wrapper", () => {
    const firstDataUrl = `data:image/png;base64,${Buffer.from("first image").toString("base64")}`;
    const secondDataUrl = `data:image/png;base64,${Buffer.from("second image").toString("base64")}`;
    const text = [
      JSON.stringify({
        timestamp: "2026-09-29T18:27:18.390Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-images",
          input:
            'for (const p of paths) { const r = await tools.view_image({ path: p }); text(p); image(r.image_url); }',
        },
      }),
      JSON.stringify({
        timestamp: "2026-09-29T18:27:18.557Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-images",
          output: [
            { type: "input_text", text: "Script completed\nOutput:\n" },
            { type: "input_text", text: "/tmp/previews/walking-0.7.png" },
            { type: "input_image", image_url: firstDataUrl },
            { type: "input_text", text: "/tmp/previews/running-0.7.png" },
            { type: "input_image", image_url: secondDataUrl },
          ],
        },
      }),
    ].join("\n");

    const session = parseCodexJsonl(text);

    expect(session.messages[1]?.blocks.slice(1)).toMatchObject([
      {
        type: "media",
        mediaKind: "image",
        path: "/tmp/previews/walking-0.7.png",
        title: "walking-0.7.png",
        toolName: "view_image",
      },
      {
        type: "media",
        mediaKind: "image",
        path: "/tmp/previews/running-0.7.png",
        title: "running-0.7.png",
        toolName: "view_image",
      },
    ]);
  });

  test("does not guess or leak viewed paths when a wrapper forwards fewer images than it inspected", () => {
    const dataUrl = `data:image/png;base64,${Buffer.from("captured image bytes").toString("base64")}`;
    const row = (payload: unknown, type = "response_item") => JSON.stringify({ timestamp: "2026-11-13T16:20:23.000Z", type, payload });
    const view = (path: string) => row({ type: "item_completed", item: { type: "ImageView", path } }, "event_msg");
    const session = parseCodexJsonl([
      row({ type: "custom_tool_call", name: "exec", call_id: "wrapper-images", input: 'for (const path of paths) { const r = await tools.view_image({path}); if (path === chosen) image(r.image_url); }' }),
      view("file:///tmp/first.png"), view("file:///tmp/second.png"),
      row({ type: "custom_tool_call_output", call_id: "wrapper-images", output: [{ type: "input_image", image_url: dataUrl }] }),
      row({ type: "function_call", name: "view_image", call_id: "next-image", arguments: JSON.stringify({ path: "/tmp/next.png" }) }),
      view("file:///tmp/next.png"),
      row({ type: "function_call_output", call_id: "next-image", output: [{ type: "input_image", image_url: dataUrl }] }),
    ].join("\n"));
    const results = session.messages.filter(message => message.role === "tool");
    expect(results[0]?.blocks.find(block => block.type === "media")?.path).toBeUndefined();
    expect(results[1]?.blocks.find(block => block.type === "media")?.path).toBe("/tmp/next.png");
  });

  test("associates ImageView completion paths with pathless wrapper images", () => {
    const dataUrl = `data:image/png;base64,${Buffer.from("image bytes").toString("base64")}`;
    const text = [
      JSON.stringify({
        timestamp: "2026-09-29T18:20:00.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "exec",
          call_id: "call-images",
          input:
            'for (const p of paths) { const r = await tools.view_image({ path: p }); image(r.image_url); }',
        },
      }),
      JSON.stringify({
        timestamp: "2026-09-29T18:20:01.000Z",
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "ImageView",
            id: "exec-image-1",
            path: "file:///tmp/previews/walking-0.7.png",
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-09-29T18:20:01.100Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-images",
          output: [{ type: "input_image", image_url: dataUrl }],
        },
      }),
    ].join("\n");

    const session = parseCodexJsonl(text);

    expect(session.messages).toHaveLength(2);
    expect(session.messages[1]?.blocks[1]).toMatchObject({
      type: "media",
      mediaKind: "image",
      path: "/tmp/previews/walking-0.7.png",
      title: "walking-0.7.png",
      toolName: "view_image",
    });
  });

  test("keeps Codex image generation calls visible before media exists", () => {
    const line = JSON.stringify({
      timestamp: "2026-06-19T10:00:00.000Z",
      type: "response_item",
      payload: {
        type: "image_generation_call",
        call_id: "call-img-1",
        prompt: "a tidy agent UI",
        status: "in_progress",
      },
    });
    const session = parseCodexJsonl(line);
    expect(session.messages[0]?.blocks).toEqual([
      {
        type: "tool_use",
        toolName: "image_generation_call",
        toolInput: {
          type: "image_generation_call",
          call_id: "call-img-1",
          prompt: "a tidy agent UI",
          status: "in_progress",
        },
        toolUseId: "call-img-1",
      },
    ]);
  });

  test("unwraps Codex Desktop image generation exec scripts as prompt-bearing image tools", () => {
    const line = JSON.stringify({
      timestamp: "2026-08-13T09:07:58.268Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "call-image-wrapper",
        name: "exec",
        input:
          'const result = await tools.image_gen__imagegen({prompt:"a heroic Duberman sticker",referenced_image_paths:["/tmp/reference.png"]}); text(result.output);',
      },
    });

    const session = parseCodexJsonl(line);

    expect(session.messages[0]?.blocks).toEqual([
      {
        type: "tool_use",
        toolName: "image_generation_call",
        toolInput: {
          prompt: "a heroic Duberman sticker",
          referenced_image_paths: ["/tmp/reference.png"],
        },
        toolUseId: "call-image-wrapper",
      },
    ]);
  });

  test("renders completed Codex image generation calls as tool output media", () => {
    const bytes = Buffer.from("image bytes");
    const result = bytes.toString("base64");
    const dataUrl = `data:image/png;base64,${result}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    const line = JSON.stringify({
      timestamp: "2026-07-02T15:42:10.077Z",
      type: "response_item",
      payload: {
        type: "image_generation_call",
        callId: "ig-1",
        status: "generating",
        result,
      },
    });

    const session = parseCodexJsonl(line);

    expect(session.messages).toEqual([
      {
        role: "assistant",
        timestamp: "2026-07-02T15:42:10.077Z",
        blocks: [
          {
            type: "tool_use",
            toolName: "image_generation_call",
            toolInput: {
              type: "image_generation_call",
              callId: "ig-1",
              status: "generating",
            },
            toolUseId: "ig-1",
          },
        ],
      },
      {
        role: "tool",
        timestamp: "2026-07-02T15:42:10.077Z",
        blocks: [
          {
            type: "tool_result",
            text: "Generated image",
            toolName: "image_generation_call",
            toolUseId: "ig-1",
          },
        ],
      },
      {
        role: "assistant",
        timestamp: "2026-07-02T15:42:10.077Z",
        blocks: [
          {
            type: "media",
            mediaKind: "image",
            mimeType: "image/png",
            title: "Generated image",
            alt: "Generated image",
            toolName: "image_generation_call",
            toolUseId: "ig-1",
            text: "[image/png data stored in source transcript]",
            inlineDataHash: hash,
          },
        ],
      },
    ]);
  });

  test("renders Codex image generation completion events as results instead of promptless inputs", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-08-13T09:07:58.268Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call-image-wrapper",
          name: "exec",
          input:
            'const result = await tools.image_gen__imagegen({prompt:"a corrected ship icon"}); text(result.output);',
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-13T09:08:29.205Z",
        type: "event_msg",
        payload: {
          type: "image_generation_end",
          call_id: "call-image-wrapper",
          status: "completed",
          revised_prompt: "a corrected ship icon with clearer direction",
          savedPath: "/tmp/exec-ship.png",
        },
      }),
    ].join("\n");

    const session = parseCodexJsonl(text);

    expect(session.messages.map((message) => message.blocks[0])).toEqual([
      {
        type: "tool_use",
        toolName: "image_generation_call",
        toolInput: {
          prompt: "a corrected ship icon",
        },
        toolUseId: "call-image-wrapper",
      },
      {
        type: "tool_result",
        text: "Generated image",
        toolName: "image_generation_call",
        toolUseId: "call-image-wrapper",
      },
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/exec-ship.png",
        title: "exec-ship.png",
        toolName: "image_generation_call",
        toolUseId: "call-image-wrapper",
      }),
    ]);
  });

  test("resolves Codex image generation completion media from the source session path", async () => {
    const root = await mkdtemp(join(tmpdir(), "supergit-codex-home-"));
    const sessionId = "019fb2bd-3916-7893-87eb-22fb0eac1e6e";
    const sessionDir = join(root, ".codex", "sessions", "2026", "07", "30");
    const source = join(
      sessionDir,
      `rollout-2026-07-30T13-16-13-${sessionId}.jsonl`,
    );
    const callId = "exec-d3e8e3d9-d3ce-4996-a078-d3aa87d13cdf";
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      source,
      [
        JSON.stringify({
          timestamp: "2026-08-13T09:07:58.268Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            call_id: callId,
            name: "exec",
            input:
              'const result = await tools.image_gen__imagegen({prompt:"correct the ship direction"}); text(result.output);',
          },
        }),
        JSON.stringify({
          timestamp: "2026-08-13T09:08:29.205Z",
          type: "event_msg",
          payload: {
            type: "image_generation_end",
            call_id: callId,
            status: "completed",
            revised_prompt: "correct the ship direction",
          },
        }),
      ].join("\n") + "\n",
    );

    const session = await parseSessionFile("codex", source);

    expect(session.messages[0]?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolName: "image_generation_call",
      toolInput: { prompt: "correct the ship direction" },
    });
    expect(session.messages[2]?.blocks[0]).toMatchObject({
      type: "media",
      mediaKind: "image",
      path: join(
        root,
        ".codex",
        "generated_images",
        sessionId,
        `${callId}.png`,
      ),
      title: `${callId}.png`,
      toolName: "image_generation_call",
      toolUseId: callId,
    });
  });

  test("renders Codex view_image tool calls as visible media", () => {
    const text = JSON.stringify({
      timestamp: "2026-06-25T12:00:00.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "view_image",
        arguments: JSON.stringify({
          path: "/tmp/asset-preview.png",
          detail: "high",
        }),
        call_id: "call-view-image",
      },
    });
    const session = parseCodexJsonl(text);

    expect(session.messages[0]?.blocks).toEqual([
      {
        type: "tool_use",
        toolName: "view_image",
        toolInput: {
          path: "/tmp/asset-preview.png",
          detail: "high",
        },
        toolUseId: "call-view-image",
      },
      {
        type: "media",
        mediaKind: "image",
        path: "/tmp/asset-preview.png",
        title: "asset-preview.png",
        alt: "asset-preview.png",
      },
    ]);
  });

  test("preserves the title of a standalone browser completion and leaves quoted examples as text", () => {
    const title = 'Checked the "Save" button';
    const directive = `::browser-complete{title=${JSON.stringify(title)}}`;
    const record = (role: "user" | "assistant", text: string, phase?: string) =>
      JSON.stringify({ type: "response_item", payload: {
        type: "message", role, phase, content: [{ type: "output_text", text }],
      } });
    const parsed = parseCodexJsonl([
      record("assistant", directive, "commentary"),
      record("assistant", `\`\`\`text\n${directive}\n\`\`\``, "final_answer"),
      record("user", directive),
    ].join("\n"));
    expect(parsed.messages[0]?.blocks).toEqual([
      { type: "marker", text: "[Codex browser complete]", title },
    ]);
    expect(parsed.messages[1]?.blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining(directive) });
    expect(parsed.messages[2]?.blocks).toEqual([{ type: "text", text: directive }]);
  });

  test("splits Codex protocol markers out of assistant output text", () => {
    const text = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: [
              "Done.",
              "",
              '::git-create-branch{cwd="/Users/me/proj" branch="codex/demo"}',
              '::git-commit{cwd="/Users/me/proj"}',
              '::git-push{cwd="/Users/me/proj" branch="codex/demo"}',
            ].join("\n"),
          },
        ],
      },
    });
    const s = parseCodexJsonl(text);
    expect(s.messages[0]?.blocks).toEqual([
      { type: "text", text: "Done.\n" },
      { type: "marker", text: "[Codex git create branch: codex/demo]" },
      { type: "marker", text: "[Codex git commit]" },
      { type: "marker", text: "[Codex git push: codex/demo]" },
    ]);
  });

  test("renders Codex response_item tool calls and outputs", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-05-26T12:00:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "pwd" }),
          call_id: "call-1",
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-1",
          output: "Output:\n/Users/me/proj",
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:02.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          input: "*** Begin Patch\n...",
          call_id: "call-2",
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:03.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "call-2",
          output: "Success",
        },
      }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "pwd" },
      toolUseId: "call-1",
    });
    expect(s.messages[1]?.blocks[0]).toEqual({
      type: "tool_result",
      toolName: "exec_command",
      toolUseId: "call-1",
      text: "Output:\n/Users/me/proj",
    });
    expect(s.messages[2]?.blocks[0]).toEqual({
      type: "tool_use",
      toolName: "apply_patch",
      toolInput: "*** Begin Patch\n...",
      toolUseId: "call-2",
    });
    expect(s.messages[3]?.blocks[0]).toEqual({
      type: "tool_result",
      toolName: "apply_patch",
      toolUseId: "call-2",
      text: "Success",
    });
  });

  test("renders Codex update_plan calls as structured plan blocks", () => {
    const text = JSON.stringify({
      timestamp: "2026-06-19T22:24:16.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        name: "update_plan",
        call_id: "plan-call-1",
        arguments: JSON.stringify({
          explanation: "Tighten the visual transcript plan surface.",
          plan: [
            { step: "Read the sample session", status: "completed" },
            { step: "Add plan UI", status: "in_progress" },
            { step: "Verify behavior", status: "pending" },
          ],
        }),
      },
    });
    const s = parseCodexJsonl(text);
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "plan",
      explanation: "Tighten the visual transcript plan surface.",
      planItems: [
        { step: "Read the sample session", status: "completed" },
        { step: "Add plan UI", status: "in_progress" },
        { step: "Verify behavior", status: "pending" },
      ],
      toolName: "update_plan",
      toolInput: {
        explanation: "Tighten the visual transcript plan surface.",
        plan: [
          { step: "Read the sample session", status: "completed" },
          { step: "Add plan UI", status: "in_progress" },
          { step: "Verify behavior", status: "pending" },
        ],
      },
      toolUseId: "plan-call-1",
    });
  });

  test("renders Codex event markers and result events", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-05-26T12:00:00.000Z",
        type: "event_msg",
        payload: { type: "task_started" },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "patch_apply_end",
          call_id: "call-patch",
          stdout: "Success. Updated files\n",
          stderr: "",
          success: true,
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:02.000Z",
        type: "event_msg",
        payload: { type: "turn_aborted", reason: "interrupted" },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:03.000Z",
        type: "compacted",
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:04.000Z",
        type: "event_msg",
        payload: { type: "context_compacted" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count", info: {} },
      }),
      JSON.stringify({ type: "turn_context", payload: { cwd: "/x" } }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages.map((m) => m.blocks[0]?.type)).toEqual([
      "marker",
      "tool_result",
      "marker",
      "marker",
      "marker",
    ]);
    expect(s.messages[0]?.blocks[0]?.text).toContain("Task started");
    expect(s.messages[1]?.role).toBe("tool");
    expect(s.messages[1]?.blocks[0]).toEqual({
      type: "tool_result",
      toolName: "apply_patch",
      toolUseId: "call-patch",
      text: "Success. Updated files\n",
    });
    expect(s.messages[2]?.blocks[0]?.text).toContain("interrupted");
    expect(s.messages[3]?.blocks[0]?.text).toContain("Context compacted");
    expect(s.messages[4]?.blocks[0]?.text).toContain("Context compacted");
  });

  test("shows the provider reason when a Codex task fails", () => {
    const text = JSON.stringify({
      timestamp: "2026-08-31T07:59:36.748Z",
      type: "event_msg",
      payload: {
        type: "task_complete",
        turn_id: "turn-overloaded",
        last_agent_message: null,
        error: {
          message:
            "Selected model is at capacity. Please try a different model.",
          codex_error_info: "server_overloaded",
        },
      },
    });

    const s = parseCodexJsonl(text);

    expect(s.messages).toEqual([
      {
        role: "system",
        blocks: [
          {
            type: "marker",
            text: "[Turn failed: Selected model is at capacity. Please try a different model.]",
          },
        ],
        timestamp: "2026-08-31T07:59:36.748Z",
      },
    ]);
  });

  test("normalizes Codex token_count rows as assistant token usage", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-05-26T12:00:00.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.6-terra" },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 1234,
              cached_input_tokens: 1000,
              output_tokens: 41,
              reasoning_output_tokens: 7,
              total_tokens: 1275,
            },
          },
        },
      }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages).toEqual([
      {
        role: "assistant",
        blocks: [],
        timestamp: "2026-05-26T12:00:01.000Z",
        model: "gpt-5.6-terra",
        tokensUsed: 41,
        tokenUsage: {
          input: 1234,
          cachedInput: 1000,
          cacheWriteInput: 0,
          output: 41,
          reasoningOutput: 7,
          total: 1275,
        },
      },
    ]);
  });

  test("updates checkpoint attribution from Codex thread settings", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-08-21T12:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "gpt-5.6-sol" },
        },
      }),
      JSON.stringify({
        timestamp: "2026-08-21T12:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 100,
              output_tokens: 20,
              total_tokens: 120,
            },
          },
        },
      }),
    ].join("\n");

    expect(parseCodexJsonl(text).messages[0]?.model).toBe("gpt-5.6-sol");
  });

  test("does not count a post-compaction context snapshot as newly spent tokens", () => {
    const tokenCount = (
      last: Record<string, number>,
      total: Record<string, number>,
      timestamp: string,
    ) =>
      JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: last,
            total_token_usage: total,
          },
        },
      });
    const cumulative = {
      input_tokens: 7_212_290,
      output_tokens: 29_569,
      reasoning_output_tokens: 11_289,
      total_tokens: 7_241_859,
    };
    const text = [
      tokenCount(
        {
          input_tokens: 234_221,
          output_tokens: 2_050,
          reasoning_output_tokens: 1_497,
          total_tokens: 236_271,
        },
        cumulative,
        "2026-08-29T00:01:33.140Z",
      ),
      JSON.stringify({
        timestamp: "2026-08-29T00:02:10.354Z",
        type: "compacted",
      }),
      tokenCount(
        {
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 14_484,
        },
        cumulative,
        "2026-08-29T00:02:10.361Z",
      ),
    ].join("\n");

    const s = parseCodexJsonl(text);

    expect(s.messages).toHaveLength(2);
    expect(s.messages[0]?.tokenUsage).toMatchObject({
      input: 234_221,
      output: 2_050,
      reasoningOutput: 1_497,
      total: 236_271,
    });
    expect(s.messages[1]?.blocks).toEqual([
      {
        type: "marker",
        text: "[Context compacted]",
        compaction: { beforeTokens: 236_271, afterTokens: 14_484 },
      },
    ]);
  });

  test("normalizes cumulative Codex token_count rows as deltas", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-05-26T12:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100,
              output_tokens: 20,
              total_tokens: 120,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:02.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 145,
              output_tokens: 35,
              total_tokens: 180,
            },
          },
        },
      }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages.map((message) => message.tokenUsage?.total)).toEqual([
      120, 60,
    ]);
    expect(s.messages.map((message) => message.tokenUsage?.input)).toEqual([
      100, 45,
    ]);
    expect(s.messages.map((message) => message.tokenUsage?.output)).toEqual([
      20, 15,
    ]);
  });

  test("prefers Codex last_token_usage over cumulative totals", () => {
    const text = [
      JSON.stringify({
        timestamp: "2026-05-26T12:00:01.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              output_tokens: 200,
              total_tokens: 1200,
            },
            last_token_usage: {
              input_tokens: 120,
              output_tokens: 30,
              total_tokens: 150,
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: "2026-05-26T12:00:02.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1300,
              output_tokens: 250,
              total_tokens: 1550,
            },
          },
        },
      }),
    ].join("\n");
    const s = parseCodexJsonl(text);
    expect(s.messages.map((message) => message.tokenUsage?.total)).toEqual([
      150, 350,
    ]);
    expect(s.messages.map((message) => message.tokenUsage?.input)).toEqual([
      120, 300,
    ]);
  });

  test("pairs historical ID-less Codex web search calls with their preceding result", () => {
    const id = "ws_051bfd9fe1e4a8a00169e537d518f081";
    const action = { type: "search", query: "Codex web search protocol" };
    const text = [
      JSON.stringify({
        timestamp: "2026-04-18T12:00:01.000Z",
        type: "event_msg",
        payload: { type: "web_search_end", call_id: id, action },
      }),
      JSON.stringify({
        timestamp: "2026-04-18T12:00:01.001Z",
        type: "response_item",
        payload: { type: "web_search_call", status: "completed", action },
      }),
    ].join("\n");

    const s = parseCodexJsonl(text);

    expect(s.messages.map((message) => message.blocks[0]?.type)).toEqual([
      "tool_result",
      "tool_use",
    ]);
    expect(s.messages.map((message) => message.blocks[0]?.toolUseId)).toEqual([
      id,
      id,
    ]);
  });

  test("pairs nested Codex web search result events with an explicit invocation", () => {
    const id = "exec-471ddddc-66b0-4bba-b875-aacf234f0754";
    const action = {
      type: "search",
      queries: ["Codex nested web search protocol"],
    };
    const text = JSON.stringify({
      timestamp: "2026-07-13T19:48:59.220Z",
      type: "event_msg",
      payload: { type: "web_search_end", call_id: id, action },
    });

    const s = parseCodexJsonl(text);

    expect(s.messages.map((message) => message.blocks[0]?.type)).toEqual([
      "tool_use",
      "tool_result",
    ]);
    expect(s.messages.map((message) => message.blocks[0]?.toolUseId)).toEqual([
      id,
      id,
    ]);
  });

  test("normalizes Codex patch_apply_end changes with raw diffs", () => {
    const text = JSON.stringify({
      timestamp: "2026-05-26T12:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "patch_apply_end",
        call_id: "call-patch",
        stdout: "Success. Updated files\n",
        stderr: "",
        success: true,
        changes: {
          "/repo/src/App.svelte": {
            type: "update",
            unified_diff: "@@\n-old\n+new\n",
          },
        },
      },
    });
    const s = parseCodexJsonl(text);
    expect(s.messages.map((m) => m.role)).toEqual(["assistant", "tool"]);
    expect(s.messages[0]?.blocks[0]).toEqual({
      type: "tool_use",
      toolName: "file change",
      toolUseId: "call-patch",
      toolInput: {
        changes: {
          "/repo/src/App.svelte": {
            type: "update",
            unified_diff: "@@\n-old\n+new\n",
          },
        },
      },
    });
    expect(s.messages[1]?.blocks[0]).toEqual({
      type: "tool_result",
      toolName: "apply_patch",
      toolUseId: "call-patch",
      text: "Success. Updated files\n",
    });
  });

  test("still skips duplicate Codex message events and metadata noise", () => {
    const text = [
      JSON.stringify({ type: "event_msg", payload: { type: "user_message" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }),
      JSON.stringify({ type: "turn_context", payload: { cwd: "/x" } }),
    ].join("\n");
    expect(parseCodexJsonl(text).messages).toEqual([]);
  });
});

describe("parseCodexJsonl with a real sanitized fixture", () => {
  test("0.130 layout: extracts metadata, user prompt, and assistant reply", async () => {
    const text = await Bun.file(
      fileURLToPath(
        new URL("./fixtures/codex-real-sample.jsonl", import.meta.url),
      ),
    ).text();
    const s = parseCodexJsonl(text);
    expect(s.cwd).toBe("/Users/sanitized/proj");
    expect(s.sessionId).toBe("019e1bc1-9658-7a70-8529-42744e0c08ed");
    // Visible conversation remains clean while recorded developer context is
    // retained as its own expandable system event.
    const userMsgs = s.messages.filter((m) => m.role === "user");
    const assistantMsgs = s.messages.filter((m) => m.role === "assistant");
    expect(userMsgs).toHaveLength(1);
    expect(assistantMsgs).toHaveLength(1);
    expect(userMsgs.some((m) => m.blocks[0]?.text === "test")).toBe(true);
    expect(
      assistantMsgs.some((m) => m.blocks[0]?.text === "Test received."),
    ).toBe(true);
    expect(s.messages.filter((m) =>
      m.blocks.some((block) => block.type === "context_update"),
    )).toMatchObject([
      {
        blocks: [
          {
            type: "context_update",
            contextRole: "developer",
            contextPhase: "set",
            contextCategory: "Permissions instructions",
          },
        ],
      },
    ]);
    expect(
      [...userMsgs, ...assistantMsgs].some((m) =>
        m.blocks[0]?.text?.includes("<"),
      ),
    ).toBe(false);
    // event_msg / turn_context lines aren't messages.
    const everyHasContent = s.messages.every(
      (m) => m.blocks.length > 0 && m.blocks[0]?.text,
    );
    expect(everyHasContent).toBe(true);
  });
});

describe("getSessionResponseJson cache", () => {
  beforeEach(() => clearParseCache());

  function claudeLine(content: string, ts: string) {
    return JSON.stringify({
      type: "user",
      message: { role: "user", content },
      timestamp: ts,
    });
  }

  function claudeAssistantLine(content: string, ts: string) {
    return JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content },
      timestamp: ts,
    });
  }

  function claudeToolResultLine(content: string, ts: string) {
    return JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu-1", content }],
      },
      timestamp: ts,
    });
  }

  test("re-parses when the file's mtime+size changes (append)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, claudeLine("first", "2026-05-12T01:00:00Z") + "\n");

    const first = JSON.parse(await getSessionResponseJson("claude", path));
    expect(first.messages).toHaveLength(1);

    // Append a second line. Size changes, so even if mtime resolution is
    // coarse the cache must invalidate.
    await appendFile(path, claudeLine("second", "2026-05-12T01:00:01Z") + "\n");
    const second = JSON.parse(await getSessionResponseJson("claude", path));
    expect(second.messages).toHaveLength(2);
    expect(second.messages[1]?.blocks[0]?.text).toBe("second");
  });

  test("retains canonical context-update state across cached file appends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-context-cache-"));
    const path = join(dir, "session.jsonl");
    const contextLine = (body: string, timestamp: string) => JSON.stringify({
      timestamp,
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: body }],
      },
    });
    const original = "<skills_instructions>old</skills_instructions>";
    const changed = "<skills_instructions>new and larger</skills_instructions>";
    await writeFile(path, contextLine(original, "2026-05-12T01:00:00Z") + "\n");

    const first = JSON.parse(await getSessionResponseJson("codex", path));
    expect(first.messages[0]?.blocks[0]?.contextPhase).toBe("set");

    await appendFile(path, contextLine(changed, "2026-05-12T01:00:01Z") + "\n");
    const second = JSON.parse(await getSessionResponseJson("codex", path));
    expect(second.messages[1]?.blocks[0]).toMatchObject({
      type: "context_update",
      contextPhase: "changed",
      contextPreviousCharacters: original.length,
      contextDeltaCharacters: changed.length - original.length,
    });
  });

  test("returns cached response when mtime+size are unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, claudeLine("only", "2026-05-12T01:00:00Z") + "\n");

    // Prime the cache.
    const fixedTime = new Date("2026-05-12T01:00:00Z");
    await utimes(path, fixedTime, fixedTime);
    await getSessionResponseJson("claude", path);

    // Overwrite the content but restore mtime+size so the cache key is
    // unchanged. A cache hit should return the original ("only") payload.
    const sameLengthReplacement =
      claudeLine("xxxx", "2026-05-12T01:00:00Z") + "\n";
    expect(sameLengthReplacement.length).toBe(
      (claudeLine("only", "2026-05-12T01:00:00Z") + "\n").length,
    );
    await writeFile(path, sameLengthReplacement);
    await utimes(path, fixedTime, fixedTime);

    const b = JSON.parse(await getSessionResponseJson("claude", path));
    expect(b.messages[0]?.blocks[0]?.text).toBe("only");
  });

  test("returns an empty session for a non-existent path", async () => {
    const s = JSON.parse(
      await getSessionResponseJson("claude", "/does/not/exist.jsonl"),
    );
    expect(s.messages).toEqual([]);
    expect(s.agent).toBe("claude");
  });

  test("exposes Codex inline image data as compact session media URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    const bytes = Buffer.from("image bytes");
    const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    await writeFile(
      path,
      JSON.stringify({
        timestamp: "2026-06-19T10:00:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: { url: dataUrl } }],
        },
      }) + "\n",
    );

    const body = await getSessionResponseJson("codex", path);
    expect(body).not.toContain(dataUrl);
    const session = JSON.parse(body);
    expect(session.messages[0]?.blocks[0]).toEqual({
      type: "media",
      mediaKind: "image",
      mimeType: "image/png",
      title: "Image",
      alt: "Image",
      url: `/api/session/media?source=${encodeURIComponent(path)}&hash=${hash}`,
    });

    const media = await readSessionInlineMedia(path, hash);
    expect(media.status).toBe(200);
    if (media.status === 200) {
      expect(media.mimeType).toBe("image/png");
      expect(Buffer.from(media.bytes).toString("utf-8")).toBe("image bytes");
    }
  });

  test.each(["mcp", "base64-source"])("serves %s tool image bytes through compact transcript media URLs", async (shape) => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-images-"));
    const path = join(dir, "session.jsonl");
    const bytes = Buffer.from("captured image bytes");
    const data = bytes.toString("base64") + "\n";
    const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    const image = shape === "mcp"
      ? { type: "image", mimeType: "image/png", data, path: "/missing/original.png" }
      : { type: "image", source: { type: "base64", media_type: "image/png", data } };
    const content = [{ type: "text", text: "Screenshot captured." }, image];
    await writeFile(path, JSON.stringify({ timestamp: "2026-11-13T16:20:23.000Z", type: "response_item",
      payload: { type: "function_call_output", call_id: "image-tool", output: shape === "mcp" ? { content, structuredContent: { width: 320 } } : content } }) + "\n");
    const body = await getSessionResponseJson("codex", path);
    expect(body).not.toContain(bytes.toString("base64"));
    const session = JSON.parse(body);
    const mediaBlock = session.messages.flatMap((message: { blocks: { type: string; url?: string }[] }) => message.blocks).find((block: { type: string }) => block.type === "media");
    expect(mediaBlock?.url).toBe(`/api/session/media?source=${encodeURIComponent(path)}&hash=${hash}`);
    if (shape === "mcp") expect(body).toContain("Screenshot captured.");
    const media = await readSessionInlineMedia(path, hash);
    expect(media.status).toBe(200);
    if (media.status === 200) expect(Buffer.from(media.bytes)).toEqual(bytes);
  });

  test("exposes Codex generated image result data as compact session media URLs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    const bytes = Buffer.from("generated image bytes");
    const result = bytes.toString("base64");
    const dataUrl = `data:image/png;base64,${result}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    await writeFile(
      path,
      JSON.stringify({
        timestamp: "2026-07-02T15:42:10.077Z",
        type: "response_item",
        payload: {
          type: "image_generation_call",
          callId: "ig-1",
          status: "generating",
          result,
        },
      }) + "\n",
    );

    const body = await getSessionResponseJson("codex", path);
    expect(body).not.toContain(result);
    const session = JSON.parse(body);
    expect(session.messages[2]?.blocks[0]).toEqual({
      type: "media",
      mediaKind: "image",
      mimeType: "image/png",
      title: "Generated image",
      alt: "Generated image",
      toolName: "image_generation_call",
      toolUseId: "ig-1",
      url: `/api/session/media?source=${encodeURIComponent(path)}&hash=${hash}`,
    });

    const media = await readSessionInlineMedia(path, hash);
    expect(media.status).toBe(200);
    if (media.status === 200) {
      expect(media.mimeType).toBe("image/png");
      expect(Buffer.from(media.bytes)).toEqual(bytes);
    }
  });

  test("maxSide validates but returns original inline image data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    const bytes = Buffer.from("image bytes");
    const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    await writeFile(
      path,
      JSON.stringify({
        timestamp: "2026-06-19T10:00:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: { url: dataUrl } }],
        },
      }) + "\n",
    );

    const media = await readSessionInlineMedia(path, hash, { maxSide: 30 });

    expect(media.status).toBe(200);
    if (media.status === 200) {
      expect(Buffer.from(media.bytes)).toEqual(bytes);
      expect(media.mimeType).toBe("image/png");
    }
  });

  test("400 when maxSide is requested for non-image inline data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    const dataUrl = "data:text/plain;base64,aGVsbG8=";
    const hash = createHash("sha256").update(dataUrl).digest("hex");
    await writeFile(
      path,
      JSON.stringify({
        timestamp: "2026-06-19T10:00:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "file", file: { url: dataUrl } }],
        },
      }) + "\n",
    );

    const media = await readSessionInlineMedia(path, hash, { maxSide: 30 });

    expect(media.status).toBe(400);
  });

  test("injects manualTitle into cached JSON without busting the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, claudeLine("hi", "2026-05-12T01:00:00Z") + "\n");

    const fixedTime = new Date("2026-05-12T01:00:00Z");
    await utimes(path, fixedTime, fixedTime);

    const a = JSON.parse(await getSessionResponseJson("claude", path));
    expect(a.manualTitle).toBeUndefined();

    const b = JSON.parse(
      await getSessionResponseJson("claude", path, "my title"),
    );
    expect(b.manualTitle).toBe("my title");
    expect(b.messages).toHaveLength(1);
    // The "without title" cache entry must survive — a subsequent call
    // without a title still returns the bare session.
    const c = JSON.parse(await getSessionResponseJson("claude", path));
    expect(c.manualTitle).toBeUndefined();
  });

  test("escapes manualTitle so injection can't break the JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, claudeLine("hi", "2026-05-12T01:00:00Z") + "\n");

    const raw = await getSessionResponseJson(
      "claude",
      path,
      'evil "title" with\nnewline',
    );
    const parsed = JSON.parse(raw);
    expect(parsed.manualTitle).toBe('evil "title" with\nnewline');
  });

  test("appends incrementally: a second poll after one new line shows N+1 messages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, claudeLine("first", "2026-05-12T01:00:00Z") + "\n");

    const a = JSON.parse(await getSessionResponseJson("claude", path));
    expect(
      a.messages.map((m: { blocks: { text: string }[] }) => m.blocks[0]?.text),
    ).toEqual(["first"]);

    // Append one line — the tail parser should pick up just the new line.
    await appendFile(path, claudeLine("second", "2026-05-12T01:00:01Z") + "\n");
    const b = JSON.parse(await getSessionResponseJson("claude", path));
    expect(
      b.messages.map((m: { blocks: { text: string }[] }) => m.blocks[0]?.text),
    ).toEqual(["first", "second"]);

    // Append a third — same path again.
    await appendFile(path, claudeLine("third", "2026-05-12T01:00:02Z") + "\n");
    const c = JSON.parse(await getSessionResponseJson("claude", path));
    expect(c.messages).toHaveLength(3);
    expect(c.messages[2]?.blocks[0]?.text).toBe("third");
  });

  test("pins cwd / sessionId from the file head, not from the tail (long-session bug repro)", async () => {
    // Repro for a real session where a 22k-message Claude JSONL had the
    // session's original cwd (`/origin`) on the first line but later
    // messages recorded a sub-cwd (`/origin/sub`). Tail-only parsing
    // latched the sub-cwd, supergit launched `claude --resume` with that
    // wrong cwd, and Claude responded "No conversation found with session
    // ID" because the project directory it derives from cwd no longer
    // matched. The fix is to seed cwd/sessionId from the file's head and
    // let the tail provide only messages.
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-head-"));
    const path = join(dir, "session.jsonl");

    function lineWithCwd(
      cwd: string,
      sessionId: string,
      content: string,
      ts: string,
    ) {
      return JSON.stringify({
        type: "user",
        cwd,
        sessionId,
        message: { role: "user", content },
        timestamp: ts,
      });
    }
    // Head: the authoritative cwd + sessionId.
    await writeFile(
      path,
      lineWithCwd(
        "/origin",
        "head-session-id",
        "first",
        "2026-05-12T01:00:00Z",
      ) + "\n",
    );
    // Force the tail-read window to exclude the head by passing a tiny
    // tailBytes; the head meta read uses its own (larger) window.
    // First check the bug repro: without head pinning we'd see the tail
    // cwd. With the fix, head wins.
    await appendFile(
      path,
      lineWithCwd(
        "/origin/sub",
        "tail-session-id",
        "later",
        "2026-05-12T01:00:01Z",
      ) + "\n",
    );
    const result = await tailParseSessionFile("claude", path, 200, 64 * 1024);
    expect(result.cwd).toBe("/origin");
    expect(result.sessionId).toBe("head-session-id");
    // The tail still contributes its messages (the latest ones the UI
    // shows in the chat).
    expect(result.messages.length).toBeGreaterThan(0);
  });

  test("primes Codex tail normalization from the immediately preceding records", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-codex-tail-state-"));
    const path = join(dir, "session.jsonl");
    const developer = {
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "<skills_instructions>same</skills_instructions>" }],
      },
    };
    const rows = [
      { type: "session_meta", timestamp: "2026-09-13T10:00:00Z", payload: { id: "tail-state", cwd: "/repo" } },
      { type: "turn_context", payload: { model: "gpt-head" } },
      developer,
      { type: "ignored", padding: "x".repeat(6_000) },
      { type: "turn_context", payload: { model: "gpt-current" } },
      developer,
      { type: "ignored", padding: "x".repeat(2_000) },
      developer,
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
        },
      },
    ];
    await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n"));

    const result = await tailParseSessionFile("codex", path, 1_000, 4_096);
    expect(result.messages.find((message) => message.blocks[0]?.type === "context_update")?.blocks[0]).toMatchObject({
      type: "context_update",
      contextPhase: "reapplied",
    });
    expect(result.messages.find((message) => message.tokenUsage)?.model).toBe("gpt-current");
  });

  test("recovers a recorded Functions helper before the normal Codex tail lookback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-tool-script-"));
    const path = join(dir, "stored-tool-helper.jsonl");
    const wrapper = (id: string, input: string) => JSON.stringify({
      type: "response_item", payload: { type: "custom_tool_call", name: "exec", call_id: id, input },
    });
    const filler = JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant",
      content: [{ type: "output_text", text: "Filler ".repeat(600) }] } });
    await writeFile(path, [
      wrapper("define", 'store("scan", `async (cmd) => tools.exec_command({cmd})`)'),
      filler,
      wrapper("use", 'await eval(load("scan"))("git status --short")'),
      "",
    ].join("\n"));
    const parsed = await tailParseSessionFile("codex", path, 512, 96);
    const block = parsed.messages.flatMap(message => message.blocks).find(block => block.toolUseId === "use");
    expect(visualToolPreviewText(block)).toBe("Check git status");
    expect(parsed.messages.flatMap(message => message.blocks).some(block => block.toolUseId === "define")).toBe(false);
  });

  test("normalizes the Codex record crossing the tail boundary exactly once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-codex-tail-seam-"));
    const path = join(dir, "session.jsonl");
    const developerContext = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "prüfen" }],
      },
    });
    const lines = [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-old" } }),
      JSON.stringify({ type: "ignored", padding: "x".repeat(2_000) }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-current" } }),
      developerContext,
      developerContext,
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } },
        },
      }),
    ];
    const text = lines.join("\n");
    await writeFile(path, text);
    const umlautOffset = text.indexOf("ü");
    const seam = Buffer.byteLength(text.slice(0, umlautOffset)) + 1;

    const result = await tailParseSessionFile(
      "codex",
      path,
      Buffer.byteLength(text) - seam,
      4_096,
    );
    expect(result.messages.find((message) => message.tokenUsage)?.model).toBe("gpt-current");
    expect(result.messages.find((message) => message.blocks[0]?.type === "context_update")?.blocks[0]).toMatchObject({
      type: "context_update",
      contextPhase: "reapplied",
      text: "prüfen",
    });
  });

  test("keeps the first Codex row when the tail begins on a line boundary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "treetop-codex-tail-aligned-"));
    const path = join(dir, "session.jsonl");
    const first = JSON.stringify({ type: "ignored", padding: "x".repeat(2_000) });
    const visible = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "boundary row" }],
      },
    });
    const text = `${first}\n${visible}`;
    await writeFile(path, text);

    const result = await tailParseSessionFile(
      "codex",
      path,
      Buffer.byteLength(visible),
      4_096,
    );
    expect(result.messages[0]?.blocks[0]?.text).toBe("boundary row");
  });

  for (const agent of ["claude", "codex"] as const) {
    for (const cold of [true, false]) {
      test(`${agent} completes a record split inside a UTF-8 character on a ${cold ? "cold" : "warm"} read`, async () => {
        const path = join(await mkdtemp(join(tmpdir(), "session-split-")), "test.jsonl");
        const line = (text: string) => agent === "claude"
          ? claudeLine(text, "2026-05-12T01:00:00Z")
          : JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
        const record = Buffer.from(line("Check 🌳 now") + "\n");
        const cut = record.indexOf("🌳") + 2;
        await writeFile(path, line("first") + "\n");
        if (!cold) await getSessionResponseJson(agent, path);
        await appendFile(path, record.subarray(0, cut));
        const first = JSON.parse(await getSessionResponseJson(agent, path));
        expect(first.messages).toHaveLength(1);
        await appendFile(path, record.subarray(cut, cut + 1));
        expect(JSON.parse(await getSessionResponseJson(agent, path))).toEqual(first);
        await appendFile(path, record.subarray(cut + 1));
        const result = JSON.parse(await getSessionResponseJson(agent, path));
        expect(result.messages.map((m: NormalizedMessage) => m.blocks[0]?.text)).toEqual(["first", "Check 🌳 now"]);
      });
    }
  }

  test("a complete last record without a newline is available on first load and appears once after append", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "session-eof-")), "test.jsonl");
    await writeFile(path, claudeLine("first", "2026-05-12T01:00:00Z"));
    expect(JSON.parse(await getSessionResponseJson("claude", path)).messages).toHaveLength(1);
    await appendFile(path, "\n" + claudeLine("second", "2026-05-12T01:00:01Z") + "\n");
    expect(JSON.parse(await getSessionResponseJson("claude", path)).messages).toHaveLength(2);
  });

  test("a larger replacement at the same path does not inherit the previous conversation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-replace-"));
    const path = join(dir, "test.jsonl");
    await writeFile(path, claudeLine("old", "2026-05-12T01:00:00Z") + "\n");
    await getSessionResponseJson("claude", path);
    await writeFile(path + ".next", claudeLine("new conversation", "2026-05-12T01:00:01Z") + "\n");
    await rename(path + ".next", path);
    const { messages } = JSON.parse(await getSessionResponseJson("claude", path));
    expect(messages.map((m: NormalizedMessage) => m.blocks[0]?.text)).toEqual(["new conversation"]);
  });

  test("a large background append lets other requests run before the last record", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "session-catchup-")), "test.jsonl");
    const ts = "2026-05-12T01:00:00Z";
    await writeFile(path, claudeLine("before", ts) + "\n");
    await getSessionResponseJson("claude", path);
    const first = claudeLine("start catch-up", ts);
    const last = claudeLine("caught up 🌳", ts);
    const large = JSON.stringify({
      padding: "🌳".repeat(600_000),
      type: "user", message: { role: "user", content: "spanning chunks" }, timestamp: ts,
    });
    await appendFile(path, [first, large, last, ""].join("\n"));

    const parse = JSON.parse;
    const events: string[] = [];
    JSON.parse = (line: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (line === first) setImmediate(() => events.push("other work"));
      if (line === last) events.push("last record");
      return parse(line, reviver);
    };
    let body: string;
    try {
      body = await getSessionResponseJson("claude", path);
    } finally {
      JSON.parse = parse;
    }
    expect(events).toEqual(["other work", "last record"]);
    clearParseCache();
    expect(body).toBe(await getSessionResponseJson("claude", path));
    expect(JSON.parse(body).messages.map((m: NormalizedMessage) => m.blocks[0]?.text))
      .toEqual(["before", "start catch-up", "spanning chunks", "caught up 🌳"]);
  });

  test("overlapping refreshes apply an append only once", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "session-race-")), "test.jsonl");
    await writeFile(path, claudeLine("first", "2026-05-12T01:00:00Z") + "\n");
    await getSessionResponseJson("claude", path);
    await appendFile(path, claudeLine("second", "2026-05-12T01:00:01Z") + "\n");
    const bodies = await Promise.all(Array.from({ length: 12 }, () => getSessionResponseJson("claude", path)));
    expect(bodies.map(body => JSON.parse(body).messages.length)).toEqual(Array(12).fill(2));
    expect(JSON.parse(await getSessionResponseJson("claude", path)).messages).toHaveLength(2);
  });

  test("defers a partial last line until its trailing newline arrives", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(path, claudeLine("first", "2026-05-12T01:00:00Z") + "\n");

    // Prime the cache.
    await getSessionResponseJson("claude", path);

    // Write a line *without* a trailing newline — simulates an agent
    // mid-write. The tail parser must not try to JSON.parse it yet.
    const half = claudeLine("inprogress", "2026-05-12T01:00:01Z");
    await appendFile(path, half);
    const b = JSON.parse(await getSessionResponseJson("claude", path));
    expect(b.messages).toHaveLength(1); // still just "first"

    // Finish the line by appending the missing newline.
    await appendFile(path, "\n");
    const c = JSON.parse(await getSessionResponseJson("claude", path));
    expect(c.messages).toHaveLength(2);
    expect(c.messages[1]?.blocks[0]?.text).toBe("inprogress");
  });

  test("caps cached/returned messages at MAX_CACHED_MESSAGES (~100), keeping the most recent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    // Build a file with more than the cap. We use 150 lines — the cap is
    // 100, so we expect the returned messages to be the last 100.
    const lines: string[] = [];
    for (let i = 0; i < 150; i++) {
      lines.push(claudeLine(`msg-${i}`, `2026-05-12T01:00:00Z`));
    }
    await writeFile(path, lines.join("\n") + "\n");

    const a = JSON.parse(await getSessionResponseJson("claude", path));
    expect(a.messages).toHaveLength(100);
    // Most recent comes last, and it's "msg-149".
    expect(a.messages[99]?.blocks[0]?.text).toBe("msg-149");
    // First retained one is msg-50 (we dropped msg-0..msg-49).
    expect(a.messages[0]?.blocks[0]?.text).toBe("msg-50");

    // Append a few more — cache stays bounded.
    await appendFile(
      path,
      claudeLine("after-1", "2026-05-12T01:00:01Z") +
        "\n" +
        claudeLine("after-2", "2026-05-12T01:00:02Z") +
        "\n",
    );
    const b = JSON.parse(await getSessionResponseJson("claude", path));
    expect(b.messages).toHaveLength(100);
    expect(b.messages[99]?.blocks[0]?.text).toBe("after-2");
    expect(b.messages[98]?.blocks[0]?.text).toBe("after-1");
    // The trim still drops from the head — msg-52 is now the oldest kept.
    expect(b.messages[0]?.blocks[0]?.text).toBe("msg-52");
  });

  test("same etag can widen the returned history window on scroll-back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const lines = Array.from({ length: 300 }, (_, i) =>
      claudeLine(`msg-${i}`, "2026-05-12T01:00:00Z"),
    );
    await writeFile(path, lines.join("\n") + "\n");

    const [first] = await getSessionsBatchResults(
      [{ source: path }],
      () => "claude",
      () => undefined,
    );
    expect(first?.status).toBe(200);
    if (first?.status !== 200) throw new Error("expected first full response");
    const firstParsed = JSON.parse(first.body);
    expect(firstParsed.messages).toHaveLength(100);
    expect(firstParsed.messages[0]?.blocks[0]?.text).toBe("msg-200");

    const [widened] = await getSessionsBatchResults(
      [{ source: path, etag: first.etag, minMessages: 250 }],
      () => "claude",
      () => undefined,
    );
    expect(widened?.status).toBe(200);
    if (widened?.status !== 200) throw new Error("expected widened body");
    const widenedParsed = JSON.parse(widened.body);
    expect(widenedParsed.messages).toHaveLength(250);
    expect(widenedParsed.messages[0]?.blocks[0]?.text).toBe("msg-50");
    expect(widenedParsed.messages.at(-1)?.blocks[0]?.text).toBe("msg-299");
  });

  test("keeps the old tail and widens it to include the last two user turns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const lines: string[] = [
      claudeLine("old setup", "2026-05-12T01:00:00Z"),
      claudeAssistantLine("old done", "2026-05-12T01:00:01Z"),
      claudeLine("please fix the UI", "2026-05-12T01:00:02Z"),
    ];
    for (let i = 0; i < 120; i++) {
      lines.push(
        claudeToolResultLine(
          `tool-${i}`,
          `2026-05-12T01:${String(i + 3).padStart(2, "0")}:00Z`,
        ),
      );
    }
    lines.push(
      claudeAssistantLine("first fix done", "2026-05-12T03:03:00Z"),
      claudeLine("one more thing", "2026-05-12T03:04:00Z"),
      claudeAssistantLine("second fix done", "2026-05-12T03:05:00Z"),
    );
    await writeFile(path, lines.join("\n") + "\n");

    const parsed = JSON.parse(await getSessionResponseJson("claude", path));
    expect(parsed.messages.length).toBeGreaterThan(100);
    expect(parsed.messages[0]?.role).toBe("user");
    expect(parsed.messages[0]?.blocks[0]?.text).toBe("please fix the UI");
    expect(
      parsed.messages.filter((m: { role: string }) => m.role === "user").length,
    ).toBe(2);
    expect(parsed.messages.at(-1)?.blocks[0]?.text).toBe("second fix done");
  });

  test("does not shrink the old tail when it already has two user turns", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const lines: string[] = [];
    for (let i = 0; i < 150; i++) {
      lines.push(claudeLine(`msg-${i}`, `2026-05-12T01:00:00Z`));
    }
    await writeFile(path, lines.join("\n") + "\n");

    const parsed = JSON.parse(await getSessionResponseJson("claude", path));
    expect(parsed.messages).toHaveLength(100);
    expect(parsed.messages[0]?.blocks[0]?.text).toBe("msg-50");
    expect(parsed.messages.at(-1)?.blocks[0]?.text).toBe("msg-149");
  });

  test("widens to the containing user turn even when the capped tail already has later users", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const lines: string[] = [
      claudeLine("first user turn", "2026-05-12T01:00:00Z"),
    ];
    for (let i = 0; i < 50; i++) {
      lines.push(
        claudeToolResultLine(
          `first-turn-tool-${i}`,
          `2026-05-12T01:${String(i + 1).padStart(2, "0")}:00Z`,
        ),
      );
    }
    lines.push(
      claudeAssistantLine("first turn done", "2026-05-12T02:00:00Z"),
      claudeLine("second user turn", "2026-05-12T02:01:00Z"),
      claudeAssistantLine("second turn done", "2026-05-12T02:02:00Z"),
      claudeLine("third user turn", "2026-05-12T02:03:00Z"),
      claudeAssistantLine("third turn started", "2026-05-12T02:04:00Z"),
    );
    for (let i = 0; i < 74; i++) {
      lines.push(
        claudeToolResultLine(
          `third-turn-tool-${i}`,
          `2026-05-12T03:${String(i + 1).padStart(2, "0")}:00Z`,
        ),
      );
    }
    await writeFile(path, lines.join("\n") + "\n");

    const parsed = JSON.parse(await getSessionResponseJson("claude", path));
    expect(parsed.messages.length).toBeGreaterThan(100);
    expect(parsed.messages[0]?.role).toBe("user");
    expect(parsed.messages[0]?.blocks[0]?.text).toBe("first user turn");
    expect(parsed.messages.at(-1)?.blocks[0]?.text).toBe("third-turn-tool-73");
  });

  test("keeps the old tail and widens it to include the only recent user turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const lines: string[] = [
      claudeLine("please inspect this", "2026-05-12T01:00:00Z"),
    ];
    for (let i = 0; i < 120; i++) {
      lines.push(
        claudeToolResultLine(
          `tool-${i}`,
          `2026-05-12T01:${String(i + 1).padStart(2, "0")}:00Z`,
        ),
      );
    }
    await writeFile(path, lines.join("\n") + "\n");

    const parsed = JSON.parse(await getSessionResponseJson("claude", path));
    expect(parsed.messages.length).toBeGreaterThan(100);
    expect(parsed.messages[0]?.role).toBe("user");
    expect(parsed.messages[0]?.blocks[0]?.text).toBe("please inspect this");
    expect(parsed.messages.at(-1)?.blocks[0]?.text).toBe("tool-119");
  });

  test("restarts a cold read if the log shrinks between records", async () => {
    const source = join(await mkdtemp(join(tmpdir(), "session-shrink-")), "test.jsonl");
    const line = (text: string) => claudeLine(text, "2026-05-12T01:00:00Z");
    const old = line("old");
    await writeFile(source, old + "\n" + line("x".repeat(2_000_000)) + "\n");
    const parse = JSON.parse;
    let rewritten = false;
    JSON.parse = (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (!rewritten && text === old) {
        rewritten = true;
        writeFileSync(source, line("new") + "\n");
      }
      return parse(text, reviver);
    };
    try {
      const session = JSON.parse(await getSessionResponseJson("claude", source));
      expect(session.messages.map((m: NormalizedMessage) => m.blocks[0]?.text)).toEqual(["new"]);
    } finally {
      JSON.parse = parse;
    }
  });

  test("a bounded tail keeps complete rows at an exact newline boundary even without warmup", async () => {
    const source = join(await mkdtemp(join(tmpdir(), "session-window-")), "test.jsonl");
    for (const agent of ["claude", "codex"] as const) {
      const row = agent === "claude"
        ? claudeLine("visible", "2026-05-12T01:00:00Z")
        : JSON.stringify({ role: "user", content: "visible" });
      await writeFile(source, "earlier\n" + row + "\n");
      const tail = await tailParseSessionFile(agent, source, Buffer.byteLength(row) + 1, 0);
      expect(tail.messages.map(m => m.blocks[0]?.text)).toEqual(["visible"]);
    }
  });

  test("discarding an oversized leading fragment keeps the read buffer bounded", async () => {
    const source = join(await mkdtemp(join(tmpdir(), "session-window-")), "test.jsonl");
    const visible = Buffer.from("🌳 complete\nlast");
    const fragment = Buffer.from("x".repeat(4 * 1024 * 1024 + 30) + "\n");
    await writeFile(source, Buffer.concat([fragment, visible]));
    const fh = await open(source, "r");
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of readSessionRecordChunks(fh, 1, fragment.length + visible.length - 1, "skip-fragment")) {
        expect(chunk.buffer.byteLength).toBeLessThanOrEqual(1024 * 1024);
        chunks.push(Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).equals(visible)).toBe(true);
      for await (const chunk of readSessionRecordChunks(fh, 1, fragment.length - 2, "skip-fragment")) {
        throw new Error("fragment leaked into the tail: " + chunk.length);
      }
    } finally {
      await fh.close();
    }
  });

  test("cold reads can stop early and keep oversized records and partial UTF-8 bytes intact", async () => {
    const source = join(await mkdtemp(join(tmpdir(), "session-window-")), "test.jsonl");
    const line = (text: string) => claudeLine(text, "2026-05-12T01:00:00Z");
    const prefix = "skipped\n";
    const first = line("first") + "\n";
    const second = line("🌳".repeat(600_000)) + "\n";
    const last = Buffer.from(line("last 🌳"));
    const end = last.indexOf("🌳") + 1;
    const window = Buffer.concat([Buffer.from(first + second), last.subarray(0, end)]);
    await writeFile(source, Buffer.concat([Buffer.from(prefix), window, last.subarray(end)]));
    const fh = await open(source, "r");
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of readSessionRecordChunks(fh, prefix.length, window.length)) {
        chunks.push(Buffer.from(chunk));
      }
      expect(chunks[0]?.toString()).toBe(first);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.slice(0, -1).every(chunk => chunk.at(-1) === 10)).toBe(true);
      expect(Buffer.concat(chunks).equals(window)).toBe(true);
    } finally {
      await fh.close();
    }
    const result = await tailParseSessionFile("claude", source);
    expect(result.messages).toHaveLength(3);
    expect(result.messages[2]?.blocks[0]?.text).toBe("last 🌳");
  });

  test("widens a too-small tail instead of returning orphan tool rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const hugeToolText = "x".repeat(160 * 1024);
    const lines: string[] = [
      claudeLine("first visible user", "2026-05-12T01:00:00Z"),
    ];
    for (let i = 0; i < 64; i++) {
      lines.push(
        claudeToolResultLine(
          `${hugeToolText}-${i}`,
          `2026-05-12T01:${String(i + 1).padStart(2, "0")}:00Z`,
        ),
      );
    }
    lines.push(claudeLine("current user", "2026-05-12T03:00:00Z"));
    for (let i = 0; i < 20; i++) {
      lines.push(
        claudeToolResultLine(
          `current-tool-${i}`,
          `2026-05-12T03:${String(i + 1).padStart(2, "0")}:00Z`,
        ),
      );
    }
    await writeFile(path, lines.join("\n") + "\n");

    // The first window starts in the middle of a tool sequence. Once
    // we know it needs widening, leave the rest for the wider read.
    const parse = JSON.parse;
    const finalLine = lines.at(-1)!;
    let parses = 0;
    JSON.parse = (line: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (line === finalLine) parses++;
      return parse(line, reviver);
    };
    let body: string;
    try {
      body = await getSessionResponseJson("claude", path);
    } finally {
      JSON.parse = parse;
    }
    const parsed = JSON.parse(body);
    expect(parses).toBe(1);
    expect(parsed.messages[0]?.role).toBe("user");
    expect(parsed.messages[0]?.blocks[0]?.text).toBe("first visible user");
    expect(
      parsed.messages.filter((m: { role: string }) => m.role === "user").length,
    ).toBe(2);
    expect(parsed.messages.at(-1)?.blocks[0]?.text).toBe("current-tool-19");
  });

  test("clips oversized strings inside tool_use.toolInput (Write/Edit content)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    const huge = "y".repeat(32 * 1024);
    const line = JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu-1",
            name: "Write",
            input: { file_path: "/tmp/big.ts", content: huge },
          },
        ],
      },
      timestamp: "2026-05-12T01:00:00Z",
    });
    await writeFile(path, line + "\n");

    const s = JSON.parse(await getSessionResponseJson("claude", path));
    const blk = s.messages[0].blocks[0];
    expect(blk.type).toBe("tool_use");
    expect(blk.toolInput.file_path).toBe("/tmp/big.ts");
    // content was clipped — much shorter than the 32 KB original.
    expect(typeof blk.toolInput.content).toBe("string");
    expect(blk.toolInput.content.length).toBeLessThan(huge.length);
    expect(blk.toolInput.content).toContain("truncated by supergit");
  });

  test("clips oversized tool_result text in the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");

    // A tool_result whose text exceeds the 16 KB clip — we use 32 KB so
    // the truncation is obvious.
    const huge = "x".repeat(32 * 1024);
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-1",
            content: huge,
          },
        ],
      },
      timestamp: "2026-05-12T01:00:00Z",
    });
    await writeFile(path, line + "\n");

    const s = JSON.parse(await getSessionResponseJson("claude", path));
    expect(s.messages).toHaveLength(1);
    const blk = s.messages[0].blocks[0];
    expect(blk.type).toBe("tool_result");
    // 16 KB + suffix — definitely shorter than the 32 KB original.
    expect(blk.text.length).toBeLessThan(huge.length);
    expect(blk.text).toContain("truncated by supergit");
  });

  test("falls back to a full re-parse if the file shrinks (truncation)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-session-cache-"));
    const path = join(dir, "session.jsonl");
    await writeFile(
      path,
      claudeLine("a", "2026-05-12T01:00:00Z") +
        "\n" +
        claudeLine("b", "2026-05-12T01:00:01Z") +
        "\n",
    );
    const before = JSON.parse(await getSessionResponseJson("claude", path));
    expect(before.messages).toHaveLength(2);

    // Replace the file with shorter content — simulates the agent
    // rolling its own log or starting fresh.
    await writeFile(path, claudeLine("only", "2026-05-12T01:00:02Z") + "\n");
    const after = JSON.parse(await getSessionResponseJson("claude", path));
    expect(after.messages).toHaveLength(1);
    expect(after.messages[0]?.blocks[0]?.text).toBe("only");
  });
});

describe("parseSessionFile", () => {
  test("returns an empty session for a non-existent path", async () => {
    const s = await parseSessionFile("claude", "/does/not/exist.jsonl");
    expect(s.messages).toEqual([]);
  });
});

describe("getSessionsBatchResults", () => {
  beforeEach(() => clearParseCache());

  function claudeLine(content: string, ts: string) {
    return JSON.stringify({
      type: "user",
      message: { role: "user", content },
      timestamp: ts,
    });
  }

  const agentClaude = () => "claude" as const;
  const noTitle = () => undefined;

  test("a large batch bounds cold reads without queuing a cached transcript behind them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "session-batch-cold-"));
    const items = Array.from({ length: 50 }, (_, i) => ({ source: join(dir, i + ".jsonl") }));
    await Promise.all(items.map(({ source }, i) =>
      writeFile(source, claudeLine("prompt " + i, "2026-05-12T01:00:00Z") + "\n"),
    ));
    const warm = items.at(-1)!.source;
    await getSessionResponseJson("claude", warm);
    let started = 0, peak = 0, completedAtWarm = -1;
    const results = await getSessionsBatchResults(items, agentClaude, source => {
      // The title lookup starts a read. A new cache entry marks completion.
      const completed = sessionCacheStats().entries - 1;
      if (source === warm) completedAtWarm = completed;
      else peak = Math.max(peak, ++started - completed);
      return undefined;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(completedAtWarm).toBe(0);
    expect(results.map(r => r.status === 200 && JSON.parse(r.body).messages[0].blocks[0].text))
      .toEqual(items.map((_, i) => "prompt " + i));
  });

  test("first request (no etag) returns 200 with body + etag per source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-"));
    const a = join(dir, "a.jsonl");
    const b = join(dir, "b.jsonl");
    await writeFile(a, claudeLine("aaa", "2026-05-12T01:00:00Z") + "\n");
    await writeFile(b, claudeLine("bbb", "2026-05-12T01:00:00Z") + "\n");

    const results = await getSessionsBatchResults(
      [{ source: a }, { source: b }],
      agentClaude,
      noTitle,
    );

    expect(results).toHaveLength(2);
    const ra = results.find((r) => r.source === a)!;
    const rb = results.find((r) => r.source === b)!;
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(ra.status === 200 && ra.etag).toBeTruthy();
    const parsedA = JSON.parse((ra as { body: string }).body);
    expect(parsedA.messages[0]?.blocks[0]?.text).toBe("aaa");
  });

  test("matching etag returns 304 with no body (unchanged session)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-"));
    const a = join(dir, "a.jsonl");
    const fixed = new Date("2026-05-12T01:00:00Z");
    await writeFile(a, claudeLine("aaa", "2026-05-12T01:00:00Z") + "\n");
    await utimes(a, fixed, fixed);

    const [first] = await getSessionsBatchResults(
      [{ source: a }],
      agentClaude,
      noTitle,
    );
    expect(first?.status).toBe(200);
    if (first?.status !== 200) throw new Error("Missing first response");
    const { etag } = first;

    const [second] = await getSessionsBatchResults(
      [{ source: a, etag }],
      agentClaude,
      noTitle,
    );
    expect(second?.status).toBe(304);
    expect((second as { body?: string }).body).toBeUndefined();
  });

  test("a replacement with the same size and timestamp invalidates a batch cursor", async () => {
    const source = join(await mkdtemp(join(tmpdir(), "session-replace-")), "test.jsonl");
    const timestamp = new Date("2026-03-01T10:00:00Z");
    const common = "\n" + claudeLine("continue", timestamp.toISOString()) + "\n";
    await writeFile(source, claudeLine("old", timestamp.toISOString()) + common);
    await utimes(source, timestamp, timestamp);
    const [first] = await getSessionsBatchResults([{ source }], agentClaude, noTitle);
    if (first?.status !== 200) throw new Error("Missing first response");
    await writeFile(source + ".next", claudeLine("new", timestamp.toISOString()) + common);
    await utimes(source + ".next", timestamp, timestamp);
    await rename(source + ".next", source);
    const [next] = await getSessionsBatchResults([{
      source, etag: first.etag, messageCursor: [{ index: 1, hash: first.messageHashes[1]! }],
    }], agentClaude, noTitle);
    expect(next?.status).toBe(200);
    if (next?.status === 200) expect(JSON.parse(next.body).messages[0].blocks[0].text).toBe("new");
  });

  test("cached no-etag request returns hashes without reparsing the response body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-"));
    const a = join(dir, "a.jsonl");
    await writeFile(a, claudeLine("aaa", "2026-05-12T01:00:00Z") + "\n");

    const [first] = await getSessionsBatchResults(
      [{ source: a }],
      agentClaude,
      noTitle,
    );
    expect(first?.status).toBe(200);

    const parse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((text: string) => {
      parseCalls += 1;
      return parse(text);
    }) as typeof JSON.parse;
    let second: Awaited<ReturnType<typeof getSessionsBatchResults>>[number] | undefined;
    try {
      [second] = await getSessionsBatchResults(
        [{ source: a }],
        agentClaude,
        noTitle,
      );
    } finally {
      JSON.parse = parse;
    }

    expect(second?.status).toBe(200);
    expect(second?.status === 200 && second.messageHashes).toHaveLength(1);
    expect(parseCalls).toBe(0);
  });

  test("stale etag after append returns 200 with the new body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-"));
    const a = join(dir, "a.jsonl");
    await writeFile(a, claudeLine("first", "2026-05-12T01:00:00Z") + "\n");

    const [first] = await getSessionsBatchResults(
      [{ source: a }],
      agentClaude,
      noTitle,
    );
    if (first?.status !== 200) throw new Error("Missing first response");
    const { etag } = first;

    await appendFile(a, claudeLine("second", "2026-05-12T01:00:01Z") + "\n");
    const [second] = await getSessionsBatchResults(
      [{ source: a, etag }],
      agentClaude,
      noTitle,
    );
    expect(second?.status).toBe(200);
    if (second?.status !== 200) throw new Error("Missing updated response");
    const parsed = JSON.parse(second.body);
    expect(parsed.messages).toHaveLength(2);
  });

  test("a patch does not serialize the entire retained history, and later full reads stay equivalent", async () => {
    const source = join(await mkdtemp(join(tmpdir(), "session-patch-")), "test.jsonl");
    const line = (i: number) => claudeLine("message " + i, "2026-05-12T01:00:00Z");
    await writeFile(source, Array.from({ length: 100 }, (_, i) => line(i)).join("\n") + "\n");
    const [first] = await getSessionsBatchResults([{ source }], agentClaude, noTitle);
    if (first?.status !== 200) throw new Error("Missing session");
    await appendFile(source, line(100) + "\n");
    const [patch] = await getSessionsBatchResults([{
      source, etag: first.etag, messageCursor: [{ index: 99, hash: first.messageHashes[99]! }],
    }], agentClaude, () => "New title");
    if (patch?.status !== 206) throw new Error("Missing patch");
    expect(patch.patch.oldStart).toBe(1);
    expect(patch.patch.messages).toHaveLength(1);
    expect(patch.session.manualTitle).toBe("New title");
    expect(sessionCacheStats().perEntry.find(e => e.path === source)?.jsonBytes).toBe(0);
    const [full] = await getSessionsBatchResults([{ source }], agentClaude, noTitle);
    if (full?.status !== 200) throw new Error("Missing full response");
    const session = JSON.parse(full.body);
    expect(session.manualTitle).toBeUndefined();
    expect(session.messages[0].blocks[0].text).toBe("message 1");
    expect(session.messages.at(-1).blocks[0].text).toBe("message 100");
    expect(full.messageHashes).toEqual(patch.messageHashes);
    expect(full.messageHashes.slice(0, -1)).toEqual(first.messageHashes.slice(1));
    expect(sessionCacheStats().perEntry.find(e => e.path === source)?.jsonBytes).toBe(Buffer.byteLength(full.body));
  });

  for (const intervening of [false, true]) {
    test(`a delayed Codex usage snapshot updates the compacted marker${intervening ? " before an unchanged message" : ""}`, async () => {
      const source = join(await mkdtemp(join(tmpdir(), "session-compact-")), "test.jsonl");
      const agent = () => "codex" as const;
      const snapshot = (input: number, total: number) => JSON.stringify({
        type: "event_msg",
        payload: { type: "token_count", info: {
          last_token_usage: { input_tokens: input, output_tokens: 0, total_tokens: total },
          total_token_usage: { input_tokens: 600, output_tokens: 0, total_tokens: 600 },
        } },
      });
      const lines = [
        JSON.stringify({ role: "user", content: "Check progress" }),
        snapshot(600, 600),
        JSON.stringify({ type: "compacted" }),
      ];
      if (intervening) lines.push(JSON.stringify({ role: "assistant", content: "Resuming" }));
      await writeFile(source, lines.join("\n") + "\n");
      const [first] = await getSessionsBatchResults([{ source }], agent, noTitle);
      if (first?.status !== 200) throw new Error("Missing session");
      const old = JSON.parse(first.body).messages;
      const marker = old.findIndex((m: NormalizedMessage) => m.blocks[0]?.compaction);
      expect(old[marker].blocks[0].compaction).toEqual({ beforeTokens: 600 });

      await appendFile(source, snapshot(0, 40) + "\n");
      const [next] = await getSessionsBatchResults([{
        source, etag: first.etag,
        messageCursor: first.messageHashes.map((hash, index) => ({ index, hash })),
      }], agent, noTitle);
      if (next?.status !== 206) throw new Error("Expected a patch after the retained prompt");
      const messages = old.slice(next.patch.oldStart, next.patch.oldEnd).concat(next.patch.messages);
      expect(messages[marker].blocks[0].compaction).toEqual({ beforeTokens: 600, afterTokens: 40 });
      clearParseCache();
      const [fresh] = await getSessionsBatchResults([{ source }], agent, noTitle);
      if (fresh?.status !== 200) throw new Error("Missing fresh session");
      expect(next.messageHashes).toEqual(fresh.messageHashes);
      expect(JSON.parse(JSON.stringify(messages))).toEqual(JSON.parse(fresh.body).messages);
    });
  }

  test("stale etag with message hashes returns a tail patch after append", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-"));
    const a = join(dir, "a.jsonl");
    await writeFile(a, claudeLine("first", "2026-05-12T01:00:00Z") + "\n");

    const [first] = await getSessionsBatchResults(
      [{ source: a }],
      agentClaude,
      noTitle,
    );
    expect(first?.status).toBe(200);
    if (first?.status !== 200) throw new Error("expected first full response");
    const firstParsed = JSON.parse(first.body);

    await appendFile(a, claudeLine("second", "2026-05-12T01:00:01Z") + "\n");
    const [second] = await getSessionsBatchResults(
      [
        {
          source: a,
          etag: first.etag,
          messageCursor: first.messageHashes.map((hash, index) => ({
            index,
            hash,
          })),
        },
      ],
      agentClaude,
      noTitle,
    );

    expect(second?.status).toBe(206);
    if (second?.status !== 206) throw new Error("expected patch response");
    expect(second.patch.oldStart).toBe(0);
    expect(second.patch.oldEnd).toBe(1);
    expect(second.patch.messages).toHaveLength(1);
    const patchedMessages = firstParsed.messages
      .slice(second.patch.oldStart, second.patch.oldEnd)
      .concat(second.patch.messages);
    expect(
      patchedMessages.map(
        (m: { blocks: Array<{ text?: string }> }) => m.blocks[0]?.text,
      ),
    ).toEqual(["first", "second"]);
  });

  test("unresolved source (resolver returns null) returns 403", async () => {
    const results = await getSessionsBatchResults(
      [{ source: "/outside/any/root.jsonl" }],
      () => null,
      noTitle,
    );
    expect(results[0]!.status).toBe(403);
  });

  test("injects manualTitle from getTitle into the 200 body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-"));
    const a = join(dir, "a.jsonl");
    await writeFile(a, claudeLine("hi", "2026-05-12T01:00:00Z") + "\n");
    const [r] = await getSessionsBatchResults(
      [{ source: a }],
      agentClaude,
      (s) => (s === a ? "Pinned title" : undefined),
    );
    const parsed = JSON.parse((r as { body: string }).body);
    expect(parsed.manualTitle).toBe("Pinned title");
  });

  test("keeps hundreds of active on-disk sessions cached across append ticks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supergit-batch-scale-"));
    const count = 200;
    const rowsPerSession = 40;
    const sources = await Promise.all(
      Array.from({ length: count }, async (_, sessionIndex) => {
        const source = join(dir, `session-${sessionIndex}.jsonl`);
        const rows = Array.from({ length: rowsPerSession }, (_, rowIndex) =>
          claudeLine(
            `session ${sessionIndex} row ${rowIndex} ${"x".repeat(64)}`,
            `2026-05-12T01:${String(rowIndex).padStart(2, "0")}:00Z`,
          ),
        ).join("\n");
        await writeFile(source, rows + "\n");
        return source;
      }),
    );

    const t0 = performance.now();
    const first = await getSessionsBatchResults(
      sources.map((source) => ({ source })),
      agentClaude,
      noTitle,
    );
    const firstMs = performance.now() - t0;
    expect(first.every((result) => result.status === 200)).toBe(true);
    expect(sessionCacheStats().entries).toBe(count);

    await Promise.all(
      sources.map((source, index) =>
        appendFile(
          source,
          claudeLine(
            `session ${index} appended ${"y".repeat(64)}`,
            "2026-05-12T02:00:00Z",
          ) + "\n",
        ),
      ),
    );

    const t1 = performance.now();
    const second = await getSessionsBatchResults(
      first.map((result) => ({
        source: result.source,
        etag: result.status === 200 ? result.etag : undefined,
      })),
      agentClaude,
      noTitle,
    );
    const appendMs = performance.now() - t1;

    expect(second.every((result) => result.status === 200)).toBe(true);
    expect(sessionCacheStats().entries).toBe(count);
    expect(firstMs).toBeLessThan(5_000);
    expect(appendMs).toBeLessThan(1_500);
  });
});
