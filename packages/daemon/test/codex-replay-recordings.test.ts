import { describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractCodexReplayThreadIds,
  listCodexReplayRecordings,
  listCodexReplaySessions,
  readCodexReplayRecording,
  readCodexReplaySession,
} from "../src/codex-replay-recordings";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "supergit-replay-recordings-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Codex replay recording discovery", () => {
  test("extracts thread ids from recorded app-server frames", () => {
    const text = [
      JSON.stringify({
        seq: 1,
        message: {
          method: "thread/resume",
          params: { threadId: "019ed710-1a0a-7200-98ec-53f8aa8fab6b" },
        },
      }),
      JSON.stringify({
        seq: 2,
        message: {
          result: {
            thread: { id: "019ed710-1a0a-7200-98ec-53f8aa8fab6b" },
          },
        },
      }),
    ].join("\n");

    expect(extractCodexReplayThreadIds(text)).toEqual([
      "019ed710-1a0a-7200-98ec-53f8aa8fab6b",
    ]);
  });

  test("lists recordings with transcript refs from recorded thread paths", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(join(sessionsRoot, "2026", "08", "27"), { recursive: true });
      const threadId = "019ed710-1a0a-7200-98ec-53f8aa8fab6b";
      const transcriptPath = join(
        sessionsRoot,
        "2026",
        "08",
        "27",
        `rollout-2026-08-27T12-38-52-${threadId}.jsonl`,
      );
      await writeFile(
        transcriptPath,
        JSON.stringify({
          type: "session_meta",
          payload: { id: threadId, cwd: "/repo/recorded-project" },
        }),
      );
      const recordingPath = join(recordingDir, "codex-app-test.jsonl");
      await writeFile(
        recordingPath,
        `${JSON.stringify({
          seq: 1,
          message: {
            result: { thread: { id: threadId, path: transcriptPath } },
          },
        })}\n`,
      );

      const recordings = await listCodexReplayRecordings({
        recordingDir,
        sessionsRoot,
      });

      expect(recordings).toHaveLength(1);
      expect(recordings[0]?.threadIds).toEqual([threadId]);
      expect(recordings[0]?.transcriptPaths[0]?.path).toBe(transcriptPath);
      expect(recordings[0]?.transcriptPaths[0]?.cwd).toBe(
        "/repo/recorded-project",
      );
    });
  });

  test("reads a recording with its matching transcript text", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(join(sessionsRoot, "2026", "06", "17"), { recursive: true });
      const threadId = "019ed710-1a0a-7200-98ec-53f8aa8fab6b";
      const transcriptPath = join(
        sessionsRoot,
        "2026",
        "06",
        "17",
        `rollout-2026-06-17T21-30-17-${threadId}.jsonl`,
      );
      await writeFile(transcriptPath, '{"type":"session_meta"}\n');
      const recordingPath = join(recordingDir, "codex-app-test.jsonl");
      const recordingText = `${JSON.stringify({
        seq: 1,
        message: {
          method: "thread/resume",
          params: { threadId },
          result: { thread: { path: transcriptPath } },
        },
      })}\n`;
      await writeFile(recordingPath, recordingText);

      const payload = await readCodexReplayRecording({
        recordingDir,
        sessionsRoot,
        path: recordingPath,
        transcriptPath,
      });

      expect(payload.text).toBe(recordingText);
      expect(payload.transcripts).toHaveLength(1);
      expect(payload.transcripts[0]?.threadId).toBe(threadId);
      expect(payload.transcripts[0]?.text).toBe('{"type":"session_meta"}\n');
    });
  });

  test("does not eagerly read transcript bodies until one is selected", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(join(sessionsRoot, "2026", "06", "17"), { recursive: true });
      const threadId = "019ed710-1a0a-7200-98ec-53f8aa8fab6b";
      const transcriptPath = join(
        sessionsRoot,
        "2026",
        "06",
        "17",
        `rollout-2026-06-17T21-30-17-${threadId}.jsonl`,
      );
      await writeFile(transcriptPath, '{"type":"session_meta"}\n');
      const recordingPath = join(recordingDir, "codex-app-test.jsonl");
      await writeFile(
        recordingPath,
        `${JSON.stringify({
          seq: 1,
          message: {
            result: { thread: { id: threadId, path: transcriptPath } },
          },
        })}\n`,
      );

      const payload = await readCodexReplayRecording({
        recordingDir,
        sessionsRoot,
        path: recordingPath,
      });

      expect(payload.recording.transcriptPaths).toHaveLength(1);
      expect(payload.transcripts).toEqual([]);
    });
  });

  test("groups recording fragments by session with human titles and coverage counts", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(join(sessionsRoot, "2026", "08", "29"), { recursive: true });
      const threadA = "019ed710-1a0a-7200-98ec-53f8aa8fab6b";
      const threadB = "019f5e34-6ff7-7011-9d75-c7d4eb493c92";
      const transcriptA = join(
        sessionsRoot,
        "2026",
        "08",
        "29",
        `rollout-a-${threadA}.jsonl`,
      );
      await writeFile(
        transcriptA,
        [
          JSON.stringify({
            type: "session_meta",
            payload: { id: threadA, cwd: "/repo-a" },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: "Investigate the renderer freeze" },
              ],
            },
          }),
        ].join("\n"),
      );
      await writeFile(
        join(recordingDir, "one.jsonl"),
        [
          JSON.stringify({
            seq: 1,
            message: { method: "turn/start", params: { threadId: threadA } },
          }),
          JSON.stringify({
            seq: 2,
            message: { method: "turn/start", params: { threadId: threadB } },
          }),
        ].join("\n"),
      );
      await writeFile(
        join(recordingDir, "two.jsonl"),
        JSON.stringify({
          seq: 3,
          message: {
            method: "item/completed",
            params: { threadId: threadA, item: { id: "done-a" } },
          },
        }),
      );

      const sessions = await listCodexReplaySessions({
        recordingDir,
        sessionsRoot,
      });

      expect(sessions).toHaveLength(2);
      expect(
        sessions.find((session) => session.threadId === threadA),
      ).toMatchObject({
        title: "Investigate the renderer freeze",
        rpcRecordingCount: 2,
        rpcFrameCount: 2,
        hasTranscript: true,
      });
      expect(
        sessions.find((session) => session.threadId === threadB),
      ).toMatchObject({
        rpcRecordingCount: 1,
        rpcFrameCount: 1,
        hasTranscript: false,
      });
    });
  });

  test("includes canonical Codex transcripts without RPC recordings", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(sessionsRoot, { recursive: true });
      const threadId = "01a0671a-5a8f-76e3-83de-13fde305f59a";
      const source = join(sessionsRoot, `rollout-${threadId}.jsonl`);
      await writeFile(source, '{"type":"session_meta"}\n');

      const sessions = await listCodexReplaySessions({
        recordingDir,
        sessionsRoot,
        codexSessions: [
          {
            agent: "codex",
            cwd: "/repo",
            lastActive: "2026-09-03T11:54:03.428Z",
            sessionId: threadId,
            source,
            fileSizeBytes: 24,
            messageCount: 8,
            model: "gpt-5.3-codex",
            pricingUsage: [
              {
                model: "gpt-5.2-codex",
                at: "2026-09-03T11:00:00.000Z",
                usage: {
                  input: 10,
                  cachedInput: 0,
                  cacheWriteInput: 0,
                  output: 2,
                  reasoningOutput: 0,
                  total: 12,
                },
              },
            ],
            title: "Narrate open webpage live",
          },
        ],
      });

      expect(sessions).toEqual([
        expect.objectContaining({
          agent: "codex",
          threadId,
          title: "Narrate open webpage live",
          rpcRecordingCount: 0,
          rpcFrameCount: 0,
          hasTranscript: true,
          models: ["gpt-5.2-codex", "gpt-5.3-codex"],
          transcript: expect.objectContaining({
            path: source,
            messageCount: 8,
          }),
        }),
      ]);
    });
  });

  test("keeps resumed rollout files as one ordered transcript session", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(sessionsRoot, { recursive: true });
      const threadId = "01a0779b-7a3d-7cc0-a821-2a20c5c7bb8a";
      const first = join(
        sessionsRoot,
        `rollout-2026-09-06T18-44-33-${threadId}.jsonl`,
      );
      const resumed = join(
        sessionsRoot,
        `rollout-2026-09-07T00-02-15-${threadId}_child.jsonl`,
      );
      const transcript = (timestamp: string, text: string) =>
        [
          JSON.stringify({
            timestamp,
            type: "session_meta",
            payload: { id: threadId, cwd: "/repo" },
          }),
          JSON.stringify({
            timestamp,
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text }],
            },
          }),
        ].join("\n");
      await writeFile(first, transcript("2026-09-06T16:44:33Z", "First"));
      await writeFile(
        resumed,
        transcript("2026-09-06T22:02:15Z", "Continued"),
      );

      const sessions = await listCodexReplaySessions({
        recordingDir,
        sessionsRoot,
        codexSessions: [
          {
            agent: "codex",
            cwd: "/repo",
            lastActive: "2026-09-06T22:00:00Z",
            sessionId: threadId,
            source: first,
          },
          {
            agent: "codex",
            cwd: "/repo",
            lastActive: "2026-09-06T22:03:00Z",
            sessionId: threadId,
            source: resumed,
          },
        ],
      });

      expect(sessions[0]?.transcripts?.map((part) => part.path)).toEqual([
        first,
        resumed,
      ]);
      const payload = await readCodexReplaySession({
        recordingDir,
        sessionsRoot,
        threadId,
        codexSessions: [
          {
            agent: "codex",
            cwd: "/repo",
            lastActive: "2026-09-06T22:00:00Z",
            sessionId: threadId,
            source: first,
          },
          {
            agent: "codex",
            cwd: "/repo",
            lastActive: "2026-09-06T22:03:00Z",
            sessionId: threadId,
            source: resumed,
          },
        ],
      });
      expect(
        payload.transcriptSession?.messages.map(
          (message) => message.blocks[0]?.text,
        ),
      ).toEqual(["First", "Continued"]);
    });
  });

  test("bounds transcript parsing for very large replay sessions", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(sessionsRoot, { recursive: true });
      const threadId = "01a0779b-7a3d-7cc0-a821-2a20c5c7bb8b";
      const source = join(sessionsRoot, `rollout-${threadId}.jsonl`);
      const message = (text: string) =>
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
          },
        });
      await writeFile(
        source,
        [
          JSON.stringify({
            timestamp: "2026-09-06T16:44:33Z",
            type: "session_meta",
            payload: { id: threadId, cwd: "/repo" },
          }),
          message("outside bounded tail"),
          JSON.stringify({ type: "ignored", payload: "x".repeat(9 << 20) }),
          message("inside bounded tail"),
        ].join("\n"),
      );

      const payload = await readCodexReplaySession({
        recordingDir,
        sessionsRoot,
        threadId,
        codexSessions: [
          {
            agent: "codex",
            cwd: "/repo",
            lastActive: "2026-09-06T22:03:00Z",
            sessionId: threadId,
            source,
          },
        ],
      });

      expect(payload.transcriptSession?.cwd).toBe("/repo");
      expect(
        payload.transcriptSession?.messages.map(
          (entry) => entry.blocks[0]?.text,
        ),
      ).toEqual(["inside bounded tail"]);
    });
  });

  test("keeps a separately requested initial turn page without leaking another thread's response", async () => {
    await withTempDir(async (dir) => {
      const threadId = "00000000-0000-4000-8000-000000000001";
      const other = "00000000-0000-4000-8000-000000000002";
      const sessionsRoot = join(dir, "sessions");
      await mkdir(sessionsRoot);
      const rows = [
        { direction: "server", message: { id: 1, result: { thread: { id: threadId, cwd: "/example" } } } },
        { direction: "client", message: { id: 2, method: "thread/turns/list", params: { threadId } } },
        { direction: "client", message: { id: 3, method: "thread/turns/list", params: { threadId: other } } },
        { direction: "server", message: { id: 3, result: { data: [{ id: "other" }] } } },
        { direction: "server", message: { id: 2, result: { data: [{ id: "selected" }] } } },
        { direction: "server", message: { method: "turn/started", params: { threadId, turn: { id: "next" } } } },
      ];
      await writeFile(join(dir, "capture.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
      const result = await readCodexReplaySession({ recordingDir: dir, sessionsRoot, threadId });
      expect(result.recordingText.split("\n").map(line => JSON.parse(line))).toEqual([
        rows[0], rows[1], rows[4], rows[5],
      ]);
    });
  });

  test("reads the newest complete capture for a selected session", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(sessionsRoot, { recursive: true });
      const threadA = "019ed710-1a0a-7200-98ec-53f8aa8fab6b";
      const threadB = "019f5e34-6ff7-7011-9d75-c7d4eb493c92";
      await writeFile(
        join(sessionsRoot, `rollout-${threadA}.jsonl`),
        [
          JSON.stringify({ type: "session_meta", payload: { id: threadA } }),
          JSON.stringify({
            type: "compacted",
            payload: { replacement_history: ["large ignored replay data"] },
          }),
        ].join("\n"),
      );
      await writeFile(
        join(recordingDir, "one.jsonl"),
        [
          JSON.stringify({
            seq: 1,
            message: {
              method: "item/completed",
              params: { threadId: threadA },
            },
          }),
          JSON.stringify({
            seq: 2,
            message: {
              method: "item/completed",
              params: { threadId: threadB },
            },
          }),
        ].join("\n"),
      );
      await writeFile(
        join(recordingDir, "two.jsonl"),
        [
          JSON.stringify({
            seq: 3,
            direction: "server",
            message: {
              id: 4,
              result: {
                thread: { id: threadA, cwd: "/repo", turns: [] },
                initialTurnsPage: { data: [] },
              },
            },
          }),
          JSON.stringify({
            seq: 4,
            direction: "server",
            message: {
              method: "turn/completed",
              params: { threadId: threadA },
            },
          }),
        ].join("\n"),
      );

      const payload = await readCodexReplaySession({
        recordingDir,
        sessionsRoot,
        threadId: threadA,
      });

      expect(payload.session.threadId).toBe(threadA);
      expect(
        payload.recordingText
          .split("\n")
          .map(JSON.parse)
          .map((row) => row.seq),
      ).toEqual([3, 4]);
      expect(payload.recordingText).not.toContain('"seq":1');
      expect(payload.recordingText).not.toContain(threadB);
      expect(payload.transcriptText).toContain('"type":"compacted"');
      expect(payload.transcriptText).not.toContain("large ignored replay data");
    });
  });

  test("refreshes the session index when a live recording grows", async () => {
    await withTempDir(async (dir) => {
      const recordingDir = join(dir, "recordings");
      const sessionsRoot = join(dir, "sessions");
      await mkdir(recordingDir, { recursive: true });
      await mkdir(sessionsRoot, { recursive: true });
      const threadId = "019ed710-1a0a-7200-98ec-53f8aa8fab6b";
      const recording = join(recordingDir, "live.jsonl");
      const frame = (seq: number) =>
        `${JSON.stringify({ seq, message: { method: "item/completed", params: { threadId } } })}\n`;
      await writeFile(recording, frame(1));

      expect(
        (await listCodexReplaySessions({ recordingDir, sessionsRoot }))[0]
          ?.rpcFrameCount,
      ).toBe(1);
      await appendFile(recording, frame(2));
      expect(
        (await listCodexReplaySessions({ recordingDir, sessionsRoot }))[0]
          ?.rpcFrameCount,
      ).toBe(2);
    });
  });
});
