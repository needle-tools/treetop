import { describe, it, expect } from "bun:test";
import {
  nicifyCommand,
  visualWorkWithSubagentUsage,
  visualArtifactPathKind,
  visualToolArtifactContentPreview,
} from "@treetop/nicifier";
import {
  applyVisualTranscriptDeltaPatches,
  buildVisualWorkDisplayEntries,
  getVisualWorkDisplayEntryKey,
  buildVisualTranscriptItems,
  createVisualSubagentTracker,
  createSessionActivityTracker,
  createVisualMessageTracker,
  visualSubagentMetaFromBlock,
  buildVisibleVisualWorkDisplayEntries,
  cleanVisualUserText,
  cleanVisualToolResultText,
  formatVisualDurationSeconds,
  visualCompactionDetails,
  formatVisualWorkDuration,
  sessionScrollPreview,
  lastUserMessageBurst,
  lastUserMessageWithContext,
  latestSessionMessageActivityIso,
  latestVisualGoal,
  latestVisualPlan,
  mergeVisualSessionMessages,
  hasCanonicalUserMessageMatchingOptimistic,
  visualTranscriptTailKey,
  visualMessageTurnIndexes,
  reuseStableVisualTranscriptItems,
  shouldShowLiveToolTimer,
  shouldShowLiveWorkTimer,
  visualPlanFromBlock,
  visualPlanFromPayload,
  visualPendingQuestions,
  visualPathPreviewTargets,
  visualToolCallPayloadLanguage,
  visualToolCallPayloadText,
  visualToolConfigAssignments,
  visualToolConfigSummaryLabel,
  visualToolConfigTooltipText,
  visualToolCommandResultBadges,
  visualToolApprovalBadge,
  visualToolLauncherLabel,
  visualToolPreviewParts,
  visualToolPreviewText,
  visualToolReadResultPreview,
  visualToolCommandNicifierCoverage,
  visualToolWaitForDurationLabel,
  visualToolEnvAssignments,
  visualToolEnvSummaryLabel,
  visualToolEnvTooltipText,
  visualToolFetchResultBadges,
  visualToolIconNameForPreview,
  visualToolTestResultBadges,
  visualToolInlineScript,
  visualToolInlineScriptLanguageLabel,
  visualToolInlineScriptPreviewText,
  visualToolExecutionLayers,
  visualToolMediaBlocks,
  visualFileEditCountBadge,
  visualMediaPathTarget,
  visualFileEditPreview,
  visualObservedProcessOwnerToolUseBlock,
  visualToolRemoteHostLabel,
  visualTranscriptMessageWindow,
  visualTranscriptReaderWindow,
  visualWorkAutoOpenActionGroupId,
  visualWorkDetailEntries,
  visualWorkDetailGroups,
  visualWorkOverview,
  visualWorkCountLines,
  visualWorkSummary,
  visualUserImageAttachments,
  visualFileEditTotals,
  visualFileEditSummaryForBlock,
  visualObservedProcessOutput,
  visualThinkingHasExpandableBody,
  visualThinkingSummary,
  updateVisualTranscriptItems,
  withoutDuplicateOptimisticUserMessages,
  type Message,
} from "../src/last-user-message";

function msg(role: string, text: string, timestamp?: string): Message {
  return {
    role,
    blocks: [{ type: "text", text }],
    timestamp,
  };
}

function ts(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

it("streamed result badges reuse command analysis while replacement commands are reclassified", () => {
  let reads = 0;
  const tool = { type: "tool_use", toolName: "exec_command",
    toolInput: { get cmd() { reads++; return "git status --short"; } } };
  const expected = visualToolCommandResultBadges(tool);
  const initialReads = reads;
  expect(initialReads).toBeGreaterThan(0);
  for (let i = 0; i < 10; i++) {
    const result = { type: "tool_result", text: "M changed-" + i };
    visualToolTestResultBadges(tool, result);
    visualToolFetchResultBadges(tool, result);
    expect(visualToolCommandResultBadges(tool, result)).toEqual(expected);
  }
  expect(reads).toBe(initialReads);
  expect(visualToolCommandResultBadges({ ...tool, toolInput: { cmd: "git add -- src/main.ts src/test.ts" } })).not.toEqual(expected);
});

describe("session message indexes", () => {
  it("matches full scans after appends, older edits, rewinds and a window slide", () => {
    const stats = createSessionActivityTracker();
    const visual = createVisualMessageTracker();
    const first = msg("user", "prompt", "2026-09-02T10:00:00Z");
    const goal = { role: "assistant", blocks: [{ type: "goal", goalObjective: "test" }] };
    const plan = { role: "assistant", blocks: [{ type: "plan", planItems: [{ step: "start", status: "completed" }] }] };
    const messages = [first, goal, plan, ...Array.from({ length: 1024 }, () => msg("tool", "data"))];
    const end = [
      { role: "assistant", blocks: [{ type: "goal", goalStatus: "active" }] },
      msg("user", "next", "2026-09-01T10:00:00Z"),
      msg("assistant", "   "),
      { role: "assistant", blocks: [{ type: "marker", text: "done" }] },
    ];
    const edited = [msg("assistant", "replacement"), ...messages.slice(3), ...end];
    for (const history of [messages, [...messages, ...end], edited, messages, messages.slice(1), []]) {
      const index = visual(history);
      expect(index.turns).toEqual(visualMessageTurnIndexes(history));
      expect(index.plan).toEqual(latestVisualPlan(history));
      expect(index.goal).toEqual(latestVisualGoal(history));
      for (const at of [undefined, "invalid", "2026-09-01T20:00:00Z", "2026-09-03T10:00:00Z"]) {
        const activity = stats(history, at);
        expect(activity.latest).toBe(latestSessionMessageActivityIso(history, at));
        expect(activity.sampled).toBe(history.filter(m =>
          ["user", "assistant"].includes(m.role) &&
          m.blocks.some(b => ["text", "marker"].includes(b.type) && ("text" in b && b.text?.trim()))
        ).length);
      }
    }
  });

  it("does not reread old blocks on a text delta", () => {
    const stats = createSessionActivityTracker();
    const visual = createVisualMessageTracker();
    let reads = 0;
    const history = Array.from({ length: 10_000 }, () => ({
      role: "assistant", get blocks() { reads++; return [{ type: "text", text: "answer" }]; },
    }));
    stats(history);
    const original = visual(history);
    reads = 0;
    const next = [...history, msg("user", "more")];
    expect(stats(next).sampled).toBe(10_001);
    expect(visual(next).turns.length).toBe(10_001);
    expect(original.turns.length).toBe(10_000);
    expect(reads).toBeLessThan(1000);
  });
});

describe("session subagent roster", () => {
  it("refreshes paired subagent results through the real immutable stream patcher", () => {
    const track = createVisualSubagentTracker();
    const use: Message = { id: "wait", role: "assistant", blocks: [{ type: "tool_use", toolName: "wait_agent", toolUseId: "wait-call", toolInput: { targets: ["child"] } }] };
    const first = applyVisualTranscriptDeltaPatches([use], [{
      id: "wait-result", role: "tool", type: "tool_result",
      delta: '{"status":{"child":{"completed":',
      blockFields: { toolUseId: "wait-call" },
    }]);
    const originalResult = first[1];
    expect(track(first)).toMatchObject([{ id: "child", status: "unknown" }]);
    const final = applyVisualTranscriptDeltaPatches(first, [{ id: "wait-result", role: "tool", type: "tool_result", delta: '"Review complete"}}}' }]);
    expect(final[0]).toBe(use);
    expect(final[1]).not.toBe(originalResult);
    expect(originalResult?.blocks[0]?.text).toBe('{"status":{"child":{"completed":');
    expect(track(final)).toMatchObject([{ id: "child", status: "completed", result: "Review complete" }]);
  });
  it("explains an encrypted task without displaying ciphertext", () => {
    const encrypted = `gAAAAA${"a".repeat(100)}`;
    expect(visualSubagentMetaFromBlock({ type: "subagent", subagentId: "child", subagentMessage: encrypted })).toMatchObject({ task: undefined, taskEncrypted: true });
  });
  it("retains earlier agents outside the rendered tail and ignores unrelated streaming rows", () => {
    const track = createVisualSubagentTracker();
    const spawn: Message = { role: "assistant", blocks: [{ type: "subagent", subagentId: "child", subagentNickname: "review", subagentAction: "spawn", subagentStatus: "running", subagentMessage: "Check the whole change." }] };
    const messages = [spawn, ...Array.from({ length: 2000 }, () => msg("assistant", "unrelated"))];
    const roster = track(messages);
    expect(roster).toMatchObject([{ id: "child", task: "Check the whole change.", status: "running" }]);
    expect(track([...messages, msg("assistant", "new streamed text")])).toBe(roster);
    const done: Message = { role: "assistant", blocks: [{ type: "subagent", subagentId: "child", subagentStatus: "completed", subagentResult: "Reviewed." }] };
    expect(track([...messages, done])).toMatchObject([{ id: "child", task: "Check the whole change.", status: "completed", result: "Reviewed." }]);
    expect(track([])).toEqual([]);
  });
});

describe("formatVisualWorkDuration", () => {
  const start = "2026-06-22T10:00:00.000Z";

  it("keeps short durations compact", () => {
    expect(formatVisualWorkDuration(start, "2026-06-22T10:00:05.900Z")).toBe(
      "5s",
    );
    expect(formatVisualWorkDuration(start, "2026-06-22T10:02:00.000Z")).toBe(
      "2m",
    );
    expect(formatVisualWorkDuration(start, "2026-06-22T10:02:03.000Z")).toBe(
      "2m 3s",
    );
  });

  it("formats hours instead of rolling them into minutes", () => {
    expect(formatVisualWorkDuration(start, "2026-06-22T11:59:32.000Z")).toBe(
      "1hr 59m 32s",
    );
  });

  it("formats multi-day work with day and hour units", () => {
    expect(formatVisualWorkDuration(start, "2026-06-25T14:12:05.000Z")).toBe(
      "3d 4h 12m 5s",
    );
  });

  it("reuses the same duration formatter for elapsed tool timers", () => {
    expect(formatVisualDurationSeconds(1)).toBe("1s");
    expect(formatVisualDurationSeconds(119 * 60 + 32)).toBe("1hr 59m 32s");
    expect(
      formatVisualDurationSeconds(3 * 86400 + 4 * 3600 + 12 * 60 + 5),
    ).toBe("3d 4h 12m 5s");
  });

  it("formats authoritative context-compaction details for inline display", () => {
    expect(visualCompactionDetails({
      type: "marker",
      text: "[Context compacted]",
      compaction: {
        beforeTokens: 999_820,
        afterTokens: 15_028,
        durationMs: 127_824,
      },
    })).toEqual(["999,820 → 15,028 tok", "2m 7s"]);
    expect(visualCompactionDetails({
      type: "marker",
      text: "[Context compacted]",
    })).toEqual([]);
  });

  it("shows work timers only for the active open tail", () => {
    expect(
      shouldShowLiveWorkTimer({
        active: true,
        open: true,
      }),
    ).toBe(true);
    expect(
      shouldShowLiveWorkTimer({
        active: true,
        open: true,
        tail: false,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveWorkTimer({
        active: false,
        open: true,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveWorkTimer({
        active: true,
        open: false,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveWorkTimer({
        active: true,
        open: true,
        endedAt: "2026-06-22T10:00:01.000Z",
      }),
    ).toBe(false);
  });

  it("shows tool timers for any unresolved active tool, not only the tail", () => {
    expect(
      shouldShowLiveToolTimer({
        active: true,
        open: true,
        hasFinalResult: false,
      }),
    ).toBe(true);
    expect(
      shouldShowLiveToolTimer({
        active: true,
        open: true,
        hasFinalResult: true,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveToolTimer({
        active: false,
        open: true,
        hasFinalResult: false,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveToolTimer({
        active: true,
        open: false,
        hasFinalResult: false,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveToolTimer({
        active: true,
        open: true,
        endedAt: "2026-06-22T10:00:01.000Z",
        hasFinalResult: false,
      }),
    ).toBe(false);
    expect(
      shouldShowLiveToolTimer({
        active: true,
        open: true,
        hasFinalResult: false,
        canStillRun: false,
      }),
    ).toBe(false);
  });

  it("formats browser wait timers with elapsed and timeout", () => {
    const block = {
      type: "tool_use",
      toolName: "wait_for",
      toolInput: {
        text: ["facevarying_normals_matrix", "Loading done", "Clear"],
        timeout: 60_000,
      },
    };
    expect(
      visualToolWaitForDurationLabel(
        block,
        "2026-06-22T10:00:00.000Z",
        "2026-06-22T10:00:04.200Z",
      ),
    ).toBe("4s / 60s");
    expect(
      visualToolWaitForDurationLabel(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "sleep 60" },
        },
        "2026-06-22T10:00:00.000Z",
        "2026-06-22T10:00:04.200Z",
      ),
    ).toBeUndefined();
  });
});

describe("visualPendingQuestions", () => {
  const question = (id: string, text: string): Message => ({
    role: "assistant",
    blocks: [{ type: "question", questionId: id, text }],
  });

  it("returns every unanswered question after the latest user message", () => {
    expect(
      visualPendingQuestions(
        [
          msg("user", "Start"),
          question("old", "An older question"),
          msg("user", "That was answered"),
          question("scope", "Which scope?"),
          question("format", "Which format?"),
        ],
        new Set(["format"]),
      ).map((block) => block.questionId),
    ).toEqual(["scope"]);
  });

  it("does not resurrect historical questions with no current interaction", () => {
    expect(
      visualPendingQuestions([
        msg("user", "Start"),
        question("old", "An older question"),
        msg("user", "Continue"),
        msg("assistant", "Done"),
      ], new Set()),
    ).toEqual([]);
  });
});

describe("visualWorkCountLines", () => {
  it("leads a completed work summary with its step count", () => {
    expect(
      visualWorkCountLines({
        steps: 21,
        compactions: 0,
        warnings: 0,
        steerings: 0,
        subagents: 0,
      }),
    ).toEqual({ primary: "21 steps", secondary: undefined });
  });

  it("keeps exceptional counts after the primary step count", () => {
    expect(
      visualWorkCountLines({
        steps: 1,
        compactions: 1,
        warnings: 2,
        steerings: 0,
        subagents: 0,
      }),
    ).toEqual({
      primary: "1 step",
      secondary: "1 compaction, 2 warnings",
    });
  });
});

describe("latestSessionMessageActivityIso", () => {
  it("uses actual conversational timestamps and ignores empty usage rows", () => {
    expect(latestSessionMessageActivityIso([
      msg("user", "question", "2026-09-05T10:00:00.000Z"),
      msg("assistant", "answer", "2026-09-05T10:01:00.000Z"),
      {
        role: "assistant",
        blocks: [],
        timestamp: "2026-09-06T08:00:00.000Z",
        tokenUsage: {
          input: 10,
          cachedInput: 0,
          cacheWriteInput: 0,
          output: 1,
          reasoningOutput: 0,
          total: 11,
        },
      },
      msg("system", "startup replay", "2026-09-06T09:00:00.000Z"),
    ], "2026-09-05T09:00:00.000Z")).toBe("2026-09-05T10:01:00.000Z");
  });

  it("uses indexed last-message activity when the loaded tail has no conversation", () => {
    expect(latestSessionMessageActivityIso([], "2026-09-04T12:34:56.000Z"))
      .toBe("2026-09-04T12:34:56.000Z");
  });
});

describe("sessionScrollPreview", () => {
  it("keeps the answer when the last records are Claude notifications and image instructions", () => {
    const hint = "[Image: original 1600x1200, displayed at 800x600. Multiply coordinates by 2.00 to map to original image.]";
    const text = (role: string, text: string) => ({ role, blocks: [{ type: "text", text }] });
    const tail = [
      text("assistant", "Fixed the layout"),
      text("user", "<task-notification><summary>Done</summary></task-notification>"),
    ];
    expect(sessionScrollPreview(tail, hint)).toEqual({ prompt: "", reply: "Fixed the layout" });
    expect(sessionScrollPreview([], "Review this\n" + hint).prompt).toBe("Review this");
  });

  it("uses indexed text while cold, then the most recent exchange without tool output", () => {
    expect(sessionScrollPreview([], "Review this")).toEqual({ prompt: "Review this", reply: "" });
    const text = (role: string, text: string) => ({ role, blocks: [{ type: "text", text }] });
    const messages = [text("user", "Earlier"), text("assistant", "Done"), text("user", "Next")];
    expect(sessionScrollPreview(messages, "Earlier")).toEqual({ prompt: "Next", reply: "" });
    messages.push(text("assistant", "Checking"), text("tool", "internal"));
    expect(sessionScrollPreview(messages)).toEqual({ prompt: "Next", reply: "Checking" });
  });

  it("keeps an internal message and a huge transcript out of a passing row", () => {
    expect(sessionScrollPreview([], "<turn_aborted>")).toEqual({ prompt: "", reply: "" });
    const preview = sessionScrollPreview([], "a".repeat(90_000));
    expect(preview.prompt.length).toBeLessThanOrEqual(600);
    expect(preview.prompt.endsWith("…")).toBe(true);
  });
});

describe("lastUserMessageBurst", () => {
  it("excludes Codex question reply control records from pinned summaries", () => {
    const msgs = [
      msg("user", "Fix the sitemap", ts(-120000)),
      msg(
        "user",
        '<send_user_message_question_reply>\n[{"answer":"Yes, run the focused test"}]\n</send_user_message_question_reply>',
        ts(-60000),
      ),
      msg("user", "commit it", ts(-5000)),
    ];

    expect(lastUserMessageBurst(msgs)).toBe("commit it");
    expect(lastUserMessageWithContext(msgs, lastUserMessageBurst(msgs))).toBe(
      "Fix the sitemap\n[…]\ncommit it",
    );
  });

  it("returns undefined for empty messages", () => {
    expect(lastUserMessageBurst([])).toBeUndefined();
  });

  it("returns the last user message", () => {
    const msgs = [
      msg("user", "hello", ts(-60000)),
      msg("assistant", "hi there", ts(-50000)),
      msg("user", "how are you?", ts(-5000)),
    ];
    expect(lastUserMessageBurst(msgs)).toBe("how are you?");
  });

  it("joins burst messages within 30s", () => {
    const msgs = [
      msg("user", "old message", ts(-120000)),
      msg("assistant", "response", ts(-90000)),
      msg("user", "first", ts(-10000)),
      msg("user", "second", ts(-5000)),
    ];
    expect(lastUserMessageBurst(msgs)).toBe("first\nsecond");
  });

  it("stops at the burst boundary (>30s gap)", () => {
    const msgs = [
      msg("user", "before the gap", ts(-120000)),
      msg("assistant", "response", ts(-90000)),
      msg("user", "after the gap", ts(-5000)),
    ];
    expect(lastUserMessageBurst(msgs)).toBe("after the gap");
  });

  it("skips assistant messages when collecting burst", () => {
    const msgs = [
      msg("user", "first", ts(-10000)),
      msg("assistant", "reply", ts(-8000)),
      msg("user", "second", ts(-5000)),
    ];
    expect(lastUserMessageBurst(msgs)).toBe("first\nsecond");
  });

  it("skips user messages with empty text blocks", () => {
    const msgs = [
      msg("user", "real message", ts(-5000)),
      msg("user", "", ts(-3000)),
    ];
    expect(lastUserMessageBurst(msgs)).toBe("real message");
  });

  it("skips Codex turn-aborted control messages", () => {
    const msgs = [
      msg("user", "fix the TUI overlay parsing", ts(-60000)),
      msg(
        "user",
        "<turn_aborted>\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>",
        ts(-10000),
      ),
      msg("user", "continue plz", ts(-5000)),
    ];
    expect(lastUserMessageBurst(msgs)).toBe("continue plz");
    expect(lastUserMessageWithContext(msgs, lastUserMessageBurst(msgs))).toBe(
      "continue plz",
    );
  });
});

describe("latestVisualGoal", () => {
  it("uses the newest normalized goal state without requiring transcript text", () => {
    const messages: Message[] = [
      {
        role: "system",
        blocks: [
          {
            type: "goal",
            goalObjective: "Make Treetop smooth.",
            goalStatus: "active",
            goalTokensUsed: 1000,
          },
        ],
      },
      {
        role: "system",
        blocks: [
          {
            type: "goal",
            goalObjective: "Make Treetop smooth.",
            goalStatus: "blocked",
            goalTokensUsed: 2500,
            goalTimeUsedSeconds: 125,
          },
        ],
      },
    ];

    expect(latestVisualGoal(messages)).toEqual({
      objective: "Make Treetop smooth.",
      status: "blocked",
      tokensUsed: 2500,
      timeUsedSeconds: 125,
      updatedAt: undefined,
      threadId: undefined,
    });
  });
});

describe("lastUserMessageWithContext", () => {
  it("returns undefined when burst is undefined", () => {
    expect(lastUserMessageWithContext([], undefined)).toBeUndefined();
  });

  it("returns burst as-is when >= 10 chars with a space", () => {
    const msgs = [msg("user", "a long message here", ts(-5000))];
    expect(lastUserMessageWithContext(msgs, "a long message here")).toBe(
      "a long message here",
    );
  });

  it("returns burst as-is when short but no prior message exists", () => {
    const msgs = [msg("user", "yes", ts(-5000))];
    expect(lastUserMessageWithContext(msgs, "yes")).toBe("yes");
  });

  it("prepends prior message when burst is short (<10 chars)", () => {
    const msgs = [
      msg("user", "should we deploy to prod?", ts(-120000)),
      msg("assistant", "that sounds good", ts(-90000)),
      msg("user", "yes", ts(-5000)),
    ];
    const burst = lastUserMessageBurst(msgs)!;
    expect(burst).toBe("yes");
    expect(lastUserMessageWithContext(msgs, burst)).toBe(
      "should we deploy to prod?\n[…]\nyes",
    );
  });

  it("prepends prior message when burst is a single word", () => {
    const msgs = [
      msg("user", "commit these changes", ts(-120000)),
      msg("assistant", "done", ts(-90000)),
      msg("user", "push", ts(-5000)),
    ];
    const burst = lastUserMessageBurst(msgs)!;
    expect(lastUserMessageWithContext(msgs, burst)).toBe(
      "commit these changes\n[…]\npush",
    );
  });

  it("does not prepend when burst has >= 10 chars and a space", () => {
    const msgs = [
      msg("user", "old context", ts(-120000)),
      msg("assistant", "reply", ts(-90000)),
      msg("user", "short text here", ts(-5000)),
    ];
    const burst = lastUserMessageBurst(msgs)!;
    expect(lastUserMessageWithContext(msgs, burst)).toBe("short text here");
  });

  it("handles multi-message burst that is still short", () => {
    const msgs = [
      msg("user", "can you fix the bug in server.ts?", ts(-120000)),
      msg("assistant", "sure, done", ts(-90000)),
      msg("user", "ok", ts(-10000)),
      msg("user", "thx", ts(-5000)),
    ];
    const burst = lastUserMessageBurst(msgs)!;
    expect(burst).toBe("ok\nthx");
    expect(lastUserMessageWithContext(msgs, burst)).toBe(
      "can you fix the bug in server.ts?\n[…]\nok\nthx",
    );
  });
});

describe("cleanVisualUserText", () => {
  it("removes Codex image envelopes and inline image references", () => {
    expect(
      cleanVisualUserText(
        '<image name=[Image #1] path="/tmp/screen.png">\nhey remove this[Image #1]',
      ),
    ).toBe("hey remove this");
  });

  it("extracts Codex user image envelopes before cleaning text", () => {
    expect(
      visualUserImageAttachments(
        '<image name=[Image #1] path="/tmp/screen.png">\n<image name=[Image #2] path="/tmp/other.jpg">\nhey[Image #1][Image #2]',
      ),
    ).toEqual([
      { label: "Image #1", path: "/tmp/screen.png" },
      { label: "Image #2", path: "/tmp/other.jpg" },
    ]);
  });

  it("handles live Codex image envelope variants and drops orphan tags", () => {
    const text = [
      'before <image name="Image #1" path="/tmp/live one.png">',
      "<image name=[Image #2] file_path='/tmp/live-two.webp'>",
      "<image name=>",
      "after [Image #1][Image #2]",
    ].join("\n");
    expect(visualUserImageAttachments(text)).toEqual([
      { label: "Image #1", path: "/tmp/live one.png" },
      { label: "Image #2", path: "/tmp/live-two.webp" },
    ]);
    expect(cleanVisualUserText(text)).toBe("before after");
  });

  it("cleans Codex request envelopes and extracts mentioned image files", () => {
    const text = [
      "# Files mentioned by the user:",
      "",
      "codex-clipboard-d0e93634.png:",
      "/var/folders/9l/codex-clipboard-d0e93634.png",
      "",
      "## My request for Codex:",
      "Thanks, that sounds great. But seems something about our handling of these files is still wrong.",
      "[Image #1]",
    ].join("\n");

    expect(cleanVisualUserText(text)).toBe(
      "Thanks, that sounds great. But seems something about our handling of these files is still wrong.",
    );
    expect(visualUserImageAttachments(text)).toEqual([
      {
        label: "codex-clipboard-d0e93634.png",
        path: "/var/folders/9l/codex-clipboard-d0e93634.png",
      },
    ]);
  });

  it("keeps ordinary text unchanged", () => {
    expect(cleanVisualUserText("please keep this")).toBe("please keep this");
  });
});

describe("visual plan extraction", () => {
  it("extracts a typed plan block", () => {
    const plan = visualPlanFromBlock({
      type: "plan",
      explanation: "Work in clear phases.",
      planItems: [
        { step: "Read the session", status: "completed" },
        { step: "Add UI", status: "in_progress" },
        { step: "Verify", status: "pending" },
      ],
    });

    expect(plan).toMatchObject({
      explanation: "Work in clear phases.",
      completed: 1,
      inProgress: 1,
      total: 3,
      items: [
        { step: "Read the session", status: "completed" },
        { step: "Add UI", status: "in_progress" },
        { step: "Verify", status: "pending" },
      ],
    });
  });

  it("normalizes live plan payloads at the boundary", () => {
    expect(
      visualPlanFromPayload({
        explanation: "Newest snapshot.",
        plan: [
          { step: "Old step", status: "completed" },
          { step: "Next step", status: "in_progress" },
        ],
      }),
    ).toMatchObject({
      explanation: "Newest snapshot.",
      completed: 1,
      inProgress: 1,
      total: 2,
      items: [
        { step: "Old step", status: "completed" },
        { step: "Next step", status: "in_progress" },
      ],
    });
  });

  it("returns the latest normalized plan snapshot", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        blocks: [
          {
            type: "plan",
            planItems: [{ step: "Old step", status: "in_progress" }],
          },
        ],
      },
      {
        role: "assistant",
        blocks: [
          {
            type: "plan",
            explanation: "Newest snapshot.",
            planItems: [
              { step: "Old step", status: "completed" },
              { step: "Next step", status: "in_progress" },
            ],
          },
        ],
      },
    ];

    expect(latestVisualPlan(messages)).toMatchObject({
      explanation: "Newest snapshot.",
      completed: 1,
      inProgress: 1,
      total: 2,
      items: [
        { step: "Old step", status: "completed" },
        { step: "Next step", status: "in_progress" },
      ],
    });
  });

  it("does not treat raw tool_use plan calls as display plans", () => {
    expect(
      latestVisualPlan([
        {
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              toolName: "update_plan",
              toolInput: {
                plan: [
                  { step: "Should be normalized first", status: "pending" },
                ],
              },
            },
          ],
        },
      ]),
    ).toBeUndefined();
  });
});

describe("buildVisualTranscriptItems", () => {
  it("keeps Git badges in their reply without promoting a standalone badge to a response", () => {
    const user = msg("user", "Please commit the change.");
    const badge = { type: "marker", text: "[Codex git commit]" };
    const reply: Message = { role: "assistant", blocks: [
      { type: "text", text: "Updated the changelog." }, badge,
      { type: "text", text: "The workspace is ready." },
    ] };
    const items = buildVisualTranscriptItems([user, reply]);
    expect(items.at(-1)).toMatchObject({ kind: "message", blocks: reply.blocks });
    const standalone = buildVisualTranscriptItems([user, { role: "assistant", blocks: [badge] }]);
    expect(standalone.at(-1)?.kind).toBe("work");
  });

  it("keeps an in-flight browser status envelope out of assistant prose", () => {
    const pending: Message = { role: "assistant", blocks: [
      { type: "text", text: '::browser-complete{title="Stopped', streaming: true },
    ] };
    const usual: Message = { role: "assistant", blocks: [
      { type: "text", text: "Checking the browser.", streaming: true },
    ] };
    expect(buildVisualTranscriptItems([pending, usual])).toEqual([
      expect.objectContaining({ kind: "message", message: usual }),
    ]);
  });

  it("holds an unfinished Git directive while keeping streamed prose and code examples visible", () => {
    const example = ["```text", '::git-commit{cwd="/example"}', "```"].join("\n");
    const snapshot: Message = { id: "stream", role: "assistant", blocks: [
      { type: "text", text: example + "\n\nThe changelog is ready.\n::git-com" },
    ] };
    const [pending] = applyVisualTranscriptDeltaPatches([snapshot], [{
      id: "stream", role: "assistant", type: "text", blockFields: { streaming: true }, delta: "mit{cwd=",
    }]);
    const held = buildVisualTranscriptItems([pending!]).at(-1);
    expect(held).toMatchObject({ kind: "message", blocks: [
      { type: "text", text: example + "\n\nThe changelog is ready.\n" },
    ] });
    const [ready] = applyVisualTranscriptDeltaPatches([pending!], [{
      id: "stream", role: "assistant", type: "text", blockFields: { streaming: true },
      delta: '"/repo"}\nReview can start.',
    }]);
    expect(buildVisualTranscriptItems([ready!]).at(-1)).toMatchObject({
      kind: "message", blocks: [
        { type: "text", text: example + "\n\nThe changelog is ready.\n" },
        { type: "marker", text: "[Codex git commit]" },
        { type: "text", text: "Review can start." },
      ],
    });
    expect(ready?.blocks[0]?.text).toContain('::git-commit{cwd="/repo"}');
  });

  it("uses app-server turn boundaries when canonical turns omit user rows", () => {
    const messages: Message[] = [
      {
        ...msg("assistant", "Inspecting the first turn"),
        turnId: "turn-1",
        blocks: [{ type: "thinking", text: "Inspecting the first turn" }],
      },
      { ...msg("assistant", "First answer"), turnId: "turn-1" },
      {
        ...msg("assistant", "Inspecting the second turn"),
        turnId: "turn-2",
        blocks: [{ type: "thinking", text: "Inspecting the second turn" }],
      },
      { ...msg("assistant", "Second answer"), turnId: "turn-2" },
    ];

    const items = buildVisualTranscriptItems(messages);

    expect(items.map((item) => item.kind)).toEqual([
      "work",
      "message",
      "work",
      "message",
    ]);
    expect(items.filter((item) => item.kind === "work")).toHaveLength(2);
  });

  it("keeps user turns as right-alignable message items", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "please fix it", "2026-06-19T10:00:00.000Z"),
    ]);

    expect(items).toEqual([
      {
        kind: "message",
        message: msg("user", "please fix it", "2026-06-19T10:00:00.000Z"),
        blocks: [{ type: "text", text: "please fix it" }],
        messageIndex: 0,
      },
    ]);
  });

  it("collapses completed thinking and tool work before the response", () => {
    const user = msg("user", "make it nicer", "2026-06-19T10:00:00.000Z");
    const thinking: Message = {
      role: "assistant",
      timestamp: "2026-06-19T10:00:10.000Z",
      blocks: [{ type: "thinking", text: "checking the UI" }],
    };
    const tool: Message = {
      role: "tool",
      timestamp: "2026-06-19T10:00:30.000Z",
      blocks: [{ type: "tool_result", text: "tests passed" }],
    };
    const response = msg("assistant", "Done.", "2026-06-19T10:01:15.000Z");

    const items = buildVisualTranscriptItems([user, thinking, tool, response]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    expect(items[1]).toMatchObject({
      kind: "work",
      startedAt: "2026-06-19T10:00:00.000Z",
      endedAt: "2026-06-19T10:01:15.000Z",
    });
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].entries.map((entry) => entry.blocks[0]?.type)).toEqual([
      "thinking",
      "tool_result",
    ]);
  });

  it("leaves in-progress work expanded until a response exists", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "continue", "2026-06-19T10:00:00.000Z"),
      {
        role: "assistant",
        timestamp: "2026-06-19T10:00:10.000Z",
        blocks: [{ type: "thinking", text: "working" }],
      },
    ]);

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]).toMatchObject({
      kind: "work",
      open: true,
      entries: [
        {
          blocks: [{ type: "thinking", text: "working" }],
        },
      ],
    });
  });

  it("drops app-server assistant role labels before segmenting live work", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        msg("assistant", "Codex", "2026-06-19T10:00:01.000Z"),
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:02.000Z",
          blocks: [{ type: "thinking", text: "implementing stats" }],
        },
        msg("assistant", "Codex", "2026-06-19T10:00:03.000Z"),
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:04.000Z",
          blocks: [{ type: "thinking", text: "evaluating texture strategy" }],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(
      items[1].entries.flatMap((entry) =>
        entry.blocks.map((block) => block.text ?? block.type),
      ),
    ).toEqual(["implementing stats", "evaluating texture strategy"]);
  });

  it("keeps token-only app-server role labels out of visible work details", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:01.000Z",
          tokenUsage: {
            input: 12,
            cachedInput: 4,
            cacheWriteInput: 0,
            output: 3,
            reasoningOutput: 1,
            total: 15,
          },
          blocks: [{ type: "text", text: "Codex" }],
        },
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:02.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolInput: {
                cmd: "sed -n '1,20p' timelineTrackVideoAnchors.js",
              },
            },
          ],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    const displayEntries = buildVisibleVisualWorkDisplayEntries(items[1]);
    expect(visualWorkOverview(items[1], displayEntries).tokens.total).toBe(11);
    expect(
      visualWorkDetailEntries(items[1], displayEntries, { full: true }).map(
        (entry) => entry.entry.blocks[0]?.type,
      ),
    ).toEqual(["tool_use"]);
  });

  it("does not treat app-server assistant role labels as final responses", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "continue", "2026-06-19T10:00:00.000Z"),
      msg("assistant", "Codex", "2026-06-19T10:00:01.000Z"),
      {
        role: "assistant",
        timestamp: "2026-06-19T10:00:02.000Z",
        blocks: [{ type: "thinking", text: "checking the session" }],
      },
      msg("assistant", "Done.", "2026-06-19T10:00:03.000Z"),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    expect(
      items
        .filter((item) => item.kind === "message")
        .flatMap((item) => item.blocks.map((block) => block.text)),
    ).toEqual(["continue", "Done."]);
  });

  it("keeps ordinary user messages during an open Codex task as user turns", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "implement this", "2026-06-19T10:00:00.000Z"),
      {
        role: "system",
        timestamp: "2026-06-19T10:00:01.000Z",
        blocks: [{ type: "marker", text: "[Task started]" }],
      },
      msg("assistant", "I’ll start.", "2026-06-19T10:00:02.000Z"),
      msg("user", "also keep it small", "2026-06-19T10:00:03.000Z"),
      msg("assistant", "Noted.", "2026-06-19T10:00:04.000Z"),
      msg("user", "and add a test", "2026-06-19T10:00:05.000Z"),
      {
        role: "system",
        timestamp: "2026-06-19T10:00:06.000Z",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
      msg("assistant", "Done.", "2026-06-19T10:00:07.000Z"),
      msg("user", "new turn", "2026-06-19T10:00:08.000Z"),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
      "message",
      "message",
      "message",
      "message",
    ]);
    expect(
      items
        .filter((item) => item.kind === "message")
        .filter((item) => item.message.role === "user")
        .map((item) => [item.blocks[0]?.text, item.message.intent]),
    ).toEqual([
      ["implement this", undefined],
      ["also keep it small", undefined],
      ["and add a test", undefined],
      ["new turn", undefined],
    ]);
  });

  it("keeps ordinary follow-ups before later work as user turns", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "validate externally", "2026-06-01T10:00:00.000Z"),
      {
        role: "system",
        timestamp: "2026-06-01T10:00:01.000Z",
        blocks: [{ type: "marker", text: "[Task started]" }],
      },
      msg("assistant", "One remaining cleanup.", "2026-06-20T15:09:39.000Z"),
      msg("user", "also run tests", "2026-06-20T15:10:00.000Z"),
      {
        role: "assistant",
        timestamp: "2026-06-20T15:10:20.000Z",
        blocks: [{ type: "tool_use", toolName: "exec_command" }],
      },
      {
        role: "system",
        timestamp: "2026-06-20T15:20:30.000Z",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
      msg("assistant", "Done.", "2026-06-20T15:20:37.000Z"),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
      "work",
      "message",
    ]);
    if (items[3]?.kind !== "work") throw new Error("expected work item");
    expect(
      items[3].entries.map((entry) => [
        entry.message.role,
        entry.message.intent,
        entry.blocks[0]?.text ?? entry.blocks[0]?.type,
      ]),
    ).toEqual([
      ["assistant", undefined, "tool_use"],
      ["system", undefined, "[Task complete]"],
    ]);
    if (items[4]?.kind !== "message")
      throw new Error("expected final response");
    expect(items[4].blocks).toEqual([{ type: "text", text: "Done." }]);
    const followUp = items[2];
    if (followUp?.kind !== "message")
      throw new Error("expected follow-up user message");
    expect(followUp.message.role).toBe("user");
    expect(followUp.message.intent).toBeUndefined();
  });

  it("keeps clipped progress before explicit steering inside the same work round", () => {
    const steering = {
      ...msg(
        "user",
        "Woah is this a subdivision bug?",
        "2026-07-02T10:00:34.000Z",
      ),
      intent: "steer" as const,
    };
    const toolUse: Message = {
      role: "assistant",
      timestamp: "2026-07-02T10:00:37.000Z",
      blocks: [{ type: "tool_use", toolName: "exec_command" }],
    };

    const items = buildVisualTranscriptItems(
      [
        msg(
          "assistant",
          "The helper is lower in the file than I first expected.",
          "2026-07-02T10:00:32.000Z",
        ),
        steering,
        toolUse,
        msg(
          "assistant",
          "Good catch. I’m checking the authored mesh schema now.",
          "2026-07-02T10:00:41.000Z",
        ),
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["work"]);
    if (items[0]?.kind !== "work") throw new Error("expected work item");
    expect(visualWorkSummary(items[0].entries)).toMatchObject({
      steerings: 1,
    });
    expect(
      items[0].entries.map((entry) => [
        entry.message.role,
        entry.message.intent,
        entry.blocks[0]?.text ?? entry.blocks[0]?.type,
      ]),
    ).toEqual([
      [
        "assistant",
        undefined,
        "The helper is lower in the file than I first expected.",
      ],
      ["user", "steer", "Woah is this a subdivision bug?"],
      ["assistant", undefined, "tool_use"],
      [
        "assistant",
        undefined,
        "Good catch. I’m checking the authored mesh schema now.",
      ],
    ]);
  });

  it("keeps later pre-user task-start markers from making clarifications steering", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "previous request", "2026-07-02T03:54:00.000Z"),
      {
        role: "system",
        timestamp: "2026-07-02T03:55:00.000Z",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
      msg("assistant", "Previous done.", "2026-07-02T03:55:09.000Z"),
      {
        role: "system",
        timestamp: "2026-07-02T05:39:56.344Z",
        blocks: [{ type: "marker", text: "[Task started]" }],
      },
      msg("user", "OK, time for an audit", "2026-07-02T05:39:56.660Z"),
      msg("assistant", "npm run check is running.", "2026-07-02T05:41:45.416Z"),
      msg(
        "user",
        "my question was in particular about that active goal.",
        "2026-07-02T05:41:48.508Z",
      ),
      msg(
        "assistant",
        "Got it. I’ll answer specifically as an audit.",
        "2026-07-02T05:42:06.403Z",
      ),
      {
        role: "system",
        timestamp: "2026-07-02T05:49:50.624Z",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
      msg("assistant", "Final audit.", "2026-07-02T05:49:50.624Z"),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
      "message",
      "message",
      "message",
      "message",
    ]);
    expect(
      items
        .filter((item) => item.kind === "message")
        .filter((item) => item.message.role === "user")
        .map((item) => [item.blocks[0]?.text, item.message.intent]),
    ).toEqual([
      ["previous request", undefined],
      ["OK, time for an audit", undefined],
      ["my question was in particular about that active goal.", undefined],
    ]);
  });

  it("keeps the active turn expanded instead of showing a final response", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:10.000Z",
          blocks: [{ type: "thinking", text: "checking" }],
        },
        msg("assistant", "Partial streamed answer", "2026-06-19T10:00:20.000Z"),
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]).toMatchObject({
      kind: "work",
      open: true,
      entries: [
        { blocks: [{ type: "thinking", text: "checking" }] },
        { blocks: [{ type: "text", text: "Partial streamed answer" }] },
      ],
    });
  });

  it("ends active work at a turn-aborted marker", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:10.000Z",
          blocks: [{ type: "thinking", text: "working" }],
        },
        {
          role: "system",
          timestamp: "2026-06-19T10:00:15.000Z",
          blocks: [{ type: "marker", text: "[Turn aborted]" }],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]).toMatchObject({
      kind: "work",
      endedAt: "2026-06-19T10:00:15.000Z",
      open: undefined,
    });
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].entries.map((entry) => entry.blocks[0]?.type)).toEqual([
      "thinking",
      "marker",
    ]);
  });

  it("promotes an aborted steered turn to the work headline", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "continue", "2026-06-19T10:00:00.000Z"),
      {
        role: "system",
        timestamp: "2026-06-19T10:00:01.000Z",
        blocks: [{ type: "marker", text: "[Task started]" }],
      },
      {
        ...msg("user", "actually stop here", "2026-06-19T10:00:02.000Z"),
        intent: "steer",
      },
      {
        role: "system",
        timestamp: "2026-06-19T10:00:03.000Z",
        blocks: [
          {
            type: "marker",
            text: "[Turn aborted] The user interrupted the previous turn.",
          },
        ],
      },
    ]);

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1]).toMatchObject({
      terminalMarkerKind: "aborted",
      terminalMarkerLabel: "Turn aborted",
    });
    expect(visualWorkSummary(items[1].entries)).toEqual({
      steps: 0,
      compactions: 0,
      warnings: 0,
      steerings: 1,
      subagents: 0,
    });
    expect(items[1].entries.map((entry) => entry.message.role)).toEqual([
      "system",
      "user",
      "system",
    ]);
    expect(items[1].entries[1]!.message.intent).toBe("steer");
    expect(
      buildVisibleVisualWorkDisplayEntries(items[1]).map((entry) =>
        entry.kind === "marker" ? entry.markerLabel : entry.entry.message.role,
      ),
    ).toEqual(["Task started", "user"]);
  });

  it("does not count token accounting checkpoints as work steps", () => {
    const items = buildVisualTranscriptItems([
      {
        role: "system",
        timestamp: "2026-09-18T09:46:53.900Z",
        blocks: [{ type: "marker", text: "[Task started]" }],
      },
      msg("user", "do the work", "2026-09-18T09:46:54.000Z"),
      {
        role: "assistant",
        timestamp: "2026-09-18T09:47:08.000Z",
        blocks: [],
        tokenUsage: {
          input: 216_578,
          cachedInput: 8_576,
          cacheWriteInput: 0,
          output: 152,
          reasoningOutput: 0,
          total: 216_730,
        },
      },
      msg("assistant", "Done.", "2026-09-18T09:58:22.000Z"),
      {
        role: "system",
        timestamp: "2026-09-18T09:58:22.100Z",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
    ]);

    const work = items.find((item) => item.kind === "work");
    if (!work || work.kind !== "work") throw new Error("expected work item");
    expect(work.entries.some((entry) => entry.message.tokenUsage)).toBe(true);
    expect(visualWorkSummary(work.entries)).toEqual({
      steps: 0,
      compactions: 0,
      warnings: 0,
      steerings: 0,
      subagents: 0,
    });
  });

  it("keeps a live steering continuation from inheriting an earlier abort headline", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "system",
          timestamp: "2026-06-19T10:00:01.000Z",
          blocks: [{ type: "marker", text: "[Task started]" }],
        },
        msg("assistant", "I’m checking this now.", "2026-06-19T10:00:02.000Z"),
        {
          role: "system",
          timestamp: "2026-06-19T10:00:03.000Z",
          blocks: [
            {
              type: "marker",
              text: "[Turn aborted] The user interrupted the previous turn.",
            },
          ],
        },
        {
          ...msg("user", "keep going with that", "2026-06-19T10:00:04.000Z"),
          intent: "steer",
        },
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:05.000Z",
          blocks: [{ type: "thinking", text: "Continuing the same turn" }],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].terminalMarkerKind).toBeUndefined();
    expect(items[1].open).toBe(true);
    expect(visualWorkSummary(items[1].entries)).toMatchObject({
      steerings: 1,
    });
    expect(
      items[1].entries.map((entry) => [
        entry.message.role,
        entry.message.intent,
        entry.blocks[0]?.text ?? entry.blocks[0]?.type,
      ]),
    ).toEqual([
      ["system", undefined, "[Task started]"],
      ["assistant", undefined, "I’m checking this now."],
      [
        "system",
        undefined,
        "[Turn aborted] The user interrupted the previous turn.",
      ],
      ["user", "steer", "keep going with that"],
      ["assistant", undefined, "Continuing the same turn"],
    ]);
    expect(
      buildVisibleVisualWorkDisplayEntries(items[1]).map((entry) =>
        entry.kind === "marker" ? entry.markerLabel : entry.entry.message.role,
      ),
    ).toEqual(["Task started", "assistant", "user", "assistant"]);
  });

  it("ends active work at a task-complete marker", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "system",
          timestamp: "2026-06-19T10:00:01.000Z",
          blocks: [{ type: "marker", text: "[Task started]" }],
        },
        {
          role: "system",
          timestamp: "2026-06-19T10:00:15.000Z",
          blocks: [{ type: "marker", text: "[Task complete]" }],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message"]);
  });

  it("keeps late token deltas with the completed work before its answer", () => {
    const usage = (total: number): Message => ({
      role: "assistant", turnId: "first", blocks: [],
      tokenUsage: { input: total, cachedInput: 0, cacheWriteInput: 0, output: 0, reasoningOutput: 0, total },
    });
    const end = "2026-06-19T10:00:15.000Z";
    const messages: Message[] = [
      { ...msg("user", "question"), turnId: "first" },
      usage(200),
      { ...msg("assistant", "answer"), turnId: "first" },
      { role: "system", turnId: "first", timestamp: end, blocks: [{ type: "marker", text: "[Task complete]" }] },
      usage(40), usage(10),
      { ...msg("user", "next question"), turnId: "second" },
      { ...msg("assistant", "working"), turnId: "second" },
    ];
    const items = buildVisualTranscriptItems(messages, { active: true });
    expect(items.map(item => item.kind)).toEqual(["message", "work", "message", "message", "work"]);
    const work = items[1];
    if (work?.kind !== "work") throw new Error("Missing first turn");
    expect(work.endedAt).toBe(end);
    expect(work.entries.map(entry => entry.message.tokenUsage?.total).filter(Boolean)).toEqual([200, 40, 10]);
    expect(items.at(-1)).toMatchObject({ kind: "work", open: true });
  });

  it("keeps completed work expanded when no final response exists", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "system",
          timestamp: "2026-06-19T10:00:01.000Z",
          blocks: [{ type: "marker", text: "[Task started]" }],
        },
        {
          role: "assistant",
          timestamp: "2026-06-19T10:00:10.000Z",
          blocks: [{ type: "tool_use", toolName: "exec_command" }],
        },
        {
          role: "system",
          timestamp: "2026-06-19T10:00:15.000Z",
          blocks: [{ type: "marker", text: "[Task complete]" }],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]).toMatchObject({
      kind: "work",
      open: true,
    });
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].entries.map((entry) => entry.blocks[0]?.type)).toEqual([
      "marker",
      "tool_use",
      "marker",
    ]);
  });

  it("ends stale started work when a later user turn begins", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "do the deploy", "2026-06-19T10:00:00.000Z"),
        {
          role: "system",
          timestamp: "2026-06-19T10:00:01.000Z",
          blocks: [{ type: "marker", text: "[Task started]" }],
        },
        msg(
          "user",
          "that env file stays the same?",
          "2026-06-19T15:56:00.000Z",
        ),
        msg("assistant", "Correct.", "2026-06-19T15:56:11.000Z"),
      ],
      { active: false },
    );

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
    ]);
  });

  it("ends active work at an unretryable failure marker", () => {
    const items = buildVisualTranscriptItems(
      [
        msg("user", "continue", "2026-06-19T10:00:00.000Z"),
        {
          role: "system",
          timestamp: "2026-06-19T10:00:01.000Z",
          blocks: [{ type: "marker", text: "[Task started]" }],
        },
        {
          role: "system",
          timestamp: "2026-06-19T10:00:15.000Z",
          blocks: [
            {
              type: "marker",
              text: "[Turn failed: Context window exceeded]",
            },
          ],
        },
      ],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]).toMatchObject({
      kind: "work",
      endedAt: "2026-06-19T10:00:15.000Z",
      open: undefined,
    });
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(buildVisualWorkDisplayEntries(items[1].entries)).toContainEqual(
      expect.objectContaining({
        kind: "marker",
        markerKind: "failed",
        markerLabel: "Context window full",
      }),
    );
  });

  it("splits mixed assistant work and response blocks", () => {
    const mixed: Message = {
      role: "assistant",
      timestamp: "2026-06-19T10:00:20.000Z",
      blocks: [
        { type: "thinking", text: "checking" },
        { type: "text", text: "Here is the answer." },
      ],
    };
    const items = buildVisualTranscriptItems([
      msg("user", "question", "2026-06-19T10:00:00.000Z"),
      mixed,
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    if (items[2]?.kind !== "message") throw new Error("expected message item");
    expect(items[2].blocks).toEqual([
      { type: "text", text: "Here is the answer." },
    ]);
  });

  it("treats assistant media as response content", () => {
    const mediaMessage: Message = {
      role: "assistant",
      timestamp: "2026-06-19T10:00:20.000Z",
      blocks: [
        { type: "thinking", text: "generating" },
        { type: "media", text: "generated image" },
      ],
    };
    const items = buildVisualTranscriptItems([
      msg("user", "make an image", "2026-06-19T10:00:00.000Z"),
      mediaMessage,
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    if (items[2]?.kind !== "message") throw new Error("expected message item");
    expect(items[2].blocks).toEqual([
      { type: "media", text: "generated image" },
    ]);
  });

  it("attaches generated image media from the work range to the final response", () => {
    const imageTool: Message = {
      role: "assistant",
      timestamp: "2026-07-02T15:42:10.000Z",
      blocks: [
        {
          type: "tool_use",
          toolName: "image_generation_call",
          toolUseId: "ig-1",
          toolInput: { prompt: "duberman" },
        },
      ],
    };
    const imageResult: Message = {
      role: "tool",
      timestamp: "2026-07-02T15:42:10.100Z",
      blocks: [
        {
          type: "tool_result",
          toolName: "image_generation_call",
          toolUseId: "ig-1",
          text: "Generated image",
        },
      ],
    };
    const imageMedia: Message = {
      role: "assistant",
      timestamp: "2026-07-02T15:42:10.200Z",
      blocks: [
        {
          type: "media",
          text: "generated image",
          toolName: "image_generation_call",
          toolUseId: "ig-1",
        },
      ],
    };
    const finalResponse = msg(
      "assistant",
      "Generated your Duberman image.",
      "2026-07-02T15:42:11.000Z",
    );

    const items = buildVisualTranscriptItems([
      msg("user", "make an image", "2026-07-02T15:40:48.000Z"),
      imageTool,
      imageResult,
      imageMedia,
      finalResponse,
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(
      items[1].entries.some((entry) =>
        entry.blocks.some((block) => block.type === "media"),
      ),
    ).toBe(true);
    if (items[2]?.kind !== "message") throw new Error("expected message item");
    expect(items[2].blocks).toEqual([
      {
        type: "media",
        text: "generated image",
        toolName: "image_generation_call",
        toolUseId: "ig-1",
      },
      { type: "text", text: "Generated your Duberman image." },
    ]);
  });

  it("exposes generated image media paths as normal file link targets", () => {
    expect(
      visualMediaPathTarget({
        type: "media",
        mediaKind: "image",
        path: "/Users/jordan/.codex/generated_images/019fb2bd-3916-7893-87eb-22fb0eac1e6e/exec-5ecc041a-d349-42bf-9188-0f73c39570ed.png",
        title: "exec-5ecc041a-d349-42bf-9188-0f73c39570ed.png",
      }),
    ).toEqual({
      kind: "path",
      text: "exec-5ecc041a-d349-42bf-9188-0f73c39570ed.png",
      path: "/Users/jordan/.codex/generated_images/019fb2bd-3916-7893-87eb-22fb0eac1e6e/exec-5ecc041a-d349-42bf-9188-0f73c39570ed.png",
      range: "",
    });
  });

  it("folds post-response system chatter into the turn work before the final response", () => {
    const user = msg("user", "fix the bug", "2026-06-19T10:00:00.000Z");
    const earlyResponse = msg(
      "assistant",
      "I'll take a look.",
      "2026-06-19T10:00:05.000Z",
    );
    const tool: Message = {
      role: "tool",
      timestamp: "2026-06-19T10:00:20.000Z",
      blocks: [{ type: "tool_result", text: "patched file" }],
    };
    const system: Message = {
      role: "system",
      timestamp: "2026-06-19T10:01:00.000Z",
      blocks: [{ type: "text", text: "[task complete]" }],
    };
    const finalResponse = msg("assistant", "Done.", "2026-06-19T10:01:15.000Z");

    const items = buildVisualTranscriptItems([
      user,
      earlyResponse,
      tool,
      system,
      finalResponse,
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].entries.map((entry) => entry.message.role)).toEqual([
      "assistant",
      "tool",
      "system",
    ]);
    if (items[2]?.kind !== "message") throw new Error("expected message item");
    expect(items[2].blocks).toEqual([{ type: "text", text: "Done." }]);
  });

  it("keeps duplicate Codex compaction rows inside one work range", () => {
    const user = msg("user", "keep going", "2026-06-22T10:15:00.000Z");
    const before: Message = {
      role: "assistant",
      timestamp: "2026-06-22T10:40:00.000Z",
      blocks: [{ type: "thinking", text: "I’m still refactoring." }],
    };
    const compactedA: Message = {
      role: "system",
      timestamp: "2026-06-22T10:43:31.612Z",
      blocks: [{ type: "marker", text: "[Context compacted]" }],
    };
    const compactedB: Message = {
      role: "system",
      timestamp: "2026-06-22T10:43:31.661Z",
      blocks: [{ type: "marker", text: "[Context compacted]" }],
    };
    const after: Message = {
      role: "assistant",
      timestamp: "2026-06-22T10:44:00.000Z",
      blocks: [{ type: "tool_use", toolName: "exec_command" }],
    };
    const final: Message = {
      role: "assistant",
      timestamp: "2026-06-22T10:46:00.000Z",
      blocks: [{ type: "text", text: "Done." }],
    };

    const items = buildVisualTranscriptItems([
      user,
      before,
      compactedA,
      compactedB,
      after,
      final,
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].entries.map((entry) => entry.blocks[0]?.type)).toEqual([
      "thinking",
      "marker",
      "tool_use",
    ]);
    expect(visualWorkSummary(items[1].entries)).toEqual({
      steps: 2,
      compactions: 1,
      warnings: 0,
      steerings: 0,
      subagents: 0,
    });
    const displayEntries = buildVisualWorkDisplayEntries(items[1].entries);
    expect(displayEntries).toContainEqual(
      expect.objectContaining({
        kind: "marker",
        markerKind: "compacted",
        markerLabel: "Context compacted",
      }),
    );
    expect(items[1].endedAt).toBe("2026-06-22T10:46:00.000Z");
  });

  it("does not treat non-assistant text/media rows as the final response", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "please inspect this", "2026-06-19T10:00:00.000Z"),
      {
        role: "system",
        timestamp: "2026-06-19T10:00:01.000Z",
        blocks: [{ type: "text", text: "[Task started]" }],
      },
      {
        role: "tool",
        timestamp: "2026-06-19T10:00:05.000Z",
        blocks: [{ type: "tool_result", text: "tool wrote text" }],
      },
      {
        role: "assistant",
        timestamp: "2026-06-19T10:00:10.000Z",
        blocks: [{ type: "tool_use", toolName: "exec_command" }],
      },
    ]);

    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]).toMatchObject({
      kind: "work",
      open: true,
    });
  });

  it("groups a Codex turn with multiple commentary/tool bursts under the user", () => {
    const items = buildVisualTranscriptItems([
      msg("user", "fix these two UI bugs", "2026-06-19T14:20:48.142Z"),
      msg(
        "assistant",
        "I’ll inspect the transcript.",
        "2026-06-19T14:21:14.303Z",
      ),
      {
        role: "assistant",
        timestamp: "2026-06-19T14:21:14.401Z",
        blocks: [{ type: "tool_use", toolName: "exec_command" }],
      },
      {
        role: "tool",
        timestamp: "2026-06-19T14:21:14.501Z",
        blocks: [{ type: "tool_result", text: "Chunk ID: abc Output: ok" }],
      },
      msg(
        "assistant",
        "The rendering bug is isolated.",
        "2026-06-19T14:21:34.452Z",
      ),
      {
        role: "assistant",
        timestamp: "2026-06-19T14:21:34.456Z",
        blocks: [{ type: "tool_use", toolName: "exec_command" }],
      },
      {
        role: "tool",
        timestamp: "2026-06-19T14:21:34.526Z",
        blocks: [{ type: "tool_result", text: "Chunk ID: def Output: ok" }],
      },
      msg("assistant", "Done, both are fixed.", "2026-06-19T14:22:20.000Z"),
    ]);

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "work",
      "message",
    ]);
    if (items[1]?.kind !== "work") throw new Error("expected work item");
    expect(items[1].entries).toHaveLength(6);
    if (items[2]?.kind !== "message") throw new Error("expected message item");
    expect(items[2].blocks).toEqual([
      { type: "text", text: "Done, both are fixed." },
    ]);
  });

  it("collapses quick tool starts and results by tool-use id even when they are not adjacent", () => {
    const entries = [
      {
        message: {
          role: "assistant",
          timestamp: "2026-07-02T15:40:00.000Z",
          blocks: [
            { type: "tool_use", toolName: "spawn_agent", toolUseId: "call-1" },
          ],
        },
        blocks: [
          { type: "tool_use", toolName: "spawn_agent", toolUseId: "call-1" },
        ],
        messageIndex: 0,
      },
      {
        message: msg(
          "assistant",
          "Carson is on it.",
          "2026-07-02T15:40:00.200Z",
        ),
        blocks: [{ type: "text", text: "Carson is on it." }],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-07-02T15:40:00.800Z",
          blocks: [
            {
              type: "tool_result",
              toolName: "spawn_agent",
              toolUseId: "call-1",
              text: '{"agent_id":"agent-1","nickname":"Carson"}',
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolName: "spawn_agent",
            toolUseId: "call-1",
            text: '{"agent_id":"agent-1","nickname":"Carson"}',
          },
        ],
        messageIndex: 2,
      },
    ];

    const display = buildVisualWorkDisplayEntries(entries);

    expect(display.map((entry) => entry.entry.blocks[0]?.type)).toEqual([
      "tool_use",
      "text",
    ]);
    expect(display[0]?.pairedResult?.blocks[0]).toMatchObject({
      type: "tool_result",
      toolName: "spawn_agent",
      toolUseId: "call-1",
    });
  });

  it("keeps long-running tool results visible at the result point", () => {
    const entries = [
      {
        message: {
          role: "assistant",
          timestamp: "2026-07-02T15:40:00.000Z",
          blocks: [
            { type: "tool_use", toolName: "exec_command", toolUseId: "call-1" },
          ],
        },
        blocks: [
          { type: "tool_use", toolName: "exec_command", toolUseId: "call-1" },
        ],
        messageIndex: 0,
      },
      {
        message: msg("assistant", "Still running.", "2026-07-02T15:40:02.000Z"),
        blocks: [{ type: "text", text: "Still running." }],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-07-02T15:40:03.000Z",
          blocks: [
            {
              type: "tool_result",
              toolName: "exec_command",
              toolUseId: "call-1",
              text: "done",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolName: "exec_command",
            toolUseId: "call-1",
            text: "done",
          },
        ],
        messageIndex: 2,
      },
    ];

    const display = buildVisualWorkDisplayEntries(entries);

    expect(display.map((entry) => entry.entry.blocks[0]?.type)).toEqual([
      "tool_use",
      "text",
      "tool_result",
    ]);
    expect(display[2]?.pairedToolUse?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolUseId: "call-1",
    });
  });

  it("collapses a redundant subagent notification after the matching wait result", () => {
    const entries = [
      {
        message: {
          role: "assistant",
          timestamp: "2026-07-02T15:40:00.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "wait_agent",
              toolUseId: "call-wait",
              toolInput: { targets: ["agent-1"] },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "wait_agent",
            toolUseId: "call-wait",
            toolInput: { targets: ["agent-1"] },
          },
        ],
        messageIndex: 0,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-07-02T15:40:03.000Z",
          blocks: [
            {
              type: "tool_result",
              toolName: "wait_agent",
              toolUseId: "call-wait",
              text: JSON.stringify({
                status: {
                  "agent-1": { completed: "Subagent report." },
                },
              }),
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolName: "wait_agent",
            toolUseId: "call-wait",
            text: JSON.stringify({
              status: {
                "agent-1": { completed: "Subagent report." },
              },
            }),
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-07-02T15:40:03.100Z",
          blocks: [
            {
              type: "subagent",
              text: "Subagent report.",
              subagentId: "agent-1",
              subagentAction: "notification",
              subagentStatus: "completed",
              subagentResult: "Subagent report.",
            },
          ],
        },
        blocks: [
          {
            type: "subagent",
            text: "Subagent report.",
            subagentId: "agent-1",
            subagentAction: "notification",
            subagentStatus: "completed",
            subagentResult: "Subagent report.",
          },
        ],
        messageIndex: 2,
      },
    ];

    const display = buildVisualWorkDisplayEntries(entries);

    expect(display.map((entry) => entry.entry.blocks[0]?.type)).toEqual([
      "tool_use",
      "tool_result",
    ]);
    expect(display[1]?.pairedToolUse?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolName: "wait_agent",
    });
  });
});

describe("reuseStableVisualTranscriptItems", () => {
  for (const [label, before, after] of [
    [
      "media path",
      { type: "media", mediaKind: "image", path: "before.png" },
      { type: "media", mediaKind: "image", path: "after.png" },
    ],
    [
      "stream completion",
      { type: "tool_result", text: "done", streaming: true },
      { type: "tool_result", text: "done", streaming: false },
    ],
    [
      "subagent completion",
      { type: "subagent", subagentId: "child", subagentStatus: "running" },
      {
        type: "subagent",
        subagentId: "child",
        subagentStatus: "completed",
        subagentResult: "Fixed the bug",
      },
    ],
    [
      "observed file edits",
      { type: "tool_use", toolName: "exec_command" },
      {
        type: "tool_use",
        toolName: "exec_command",
        observedFileEdits: [
          { path: "changed.ts", action: "edited", additions: 2 },
        ],
      },
    ],
  ] as const) {
    it(`refreshes ${label} when the same live row receives metadata`, () => {
      const user = msg("user", "work", "2026-10-08T10:00:00.000Z");
      const first = { id: "live-row", role: "assistant", blocks: [before] } as Message;
      const updated = { ...first, blocks: [after] } as Message;
      const previous = buildVisualTranscriptItems([user, first], { active: true });
      const next = reuseStableVisualTranscriptItems(
        previous,
        buildVisualTranscriptItems([user, updated], { active: true }),
      );
      expect(next[1]).not.toBe(previous[1]);
      if (next[1]?.kind !== "work") throw new Error("expected work item");
      expect(next[1].entries[0]?.message).toBe(updated);
    });
  }

  it("refreshes compaction details without changing the marker text", () => {
    const first: Message = {
      id: "compact",
      role: "system",
      blocks: [
        {
          type: "marker",
          text: "[Context compacted]",
          compaction: { beforeTokens: 100_000 },
        },
      ],
    };
    const updated: Message = {
      ...first,
      blocks: [
        {
          ...first.blocks[0]!,
          compaction: {
            beforeTokens: 100_000,
            afterTokens: 20_000,
            durationMs: 3_000,
          },
        },
      ],
    };
    const previous = buildVisualTranscriptItems([first]);
    const next = reuseStableVisualTranscriptItems(previous, buildVisualTranscriptItems([updated]));
    expect(next[0]).not.toBe(previous[0]);
    if (next[0]?.kind !== "marker") throw new Error("expected compaction marker");
    expect(next[0].markerBlock.compaction?.afterTokens).toBe(20_000);
  });

  it("does not serialize large unchanged payloads while comparing recreated rows", () => {
    let serialized = 0;
    const toolInput = {
      patch: "x".repeat(200_000),
      toJSON() {
        serialized += 1;
        return {};
      },
    };
    const first: Message = {
      id: "heavy",
      role: "assistant",
      blocks: [{ type: "tool_use", toolName: "apply_patch", toolInput }],
    };
    const recreated: Message = { ...first, blocks: [{ ...first.blocks[0]! }] };
    const previous = buildVisualTranscriptItems([first]);
    const next = reuseStableVisualTranscriptItems(previous, buildVisualTranscriptItems([recreated]));
    expect(next[0]).toBe(previous[0]);
    expect(serialized).toBe(0);
  });

  it("preserves unchanged transcript item identities when the live tail grows", () => {
    const user = msg("user", "fix it", "2026-06-19T10:00:00.000Z");
    const firstAnswer = msg(
      "assistant",
      "I’ll inspect it.",
      "2026-06-19T10:00:02.000Z",
    );
    const secondUser = msg("user", "continue", "2026-06-19T10:00:10.000Z");
    const liveThinking: Message = {
      id: "live-thinking",
      role: "assistant",
      timestamp: "2026-06-19T10:00:12.000Z",
      blocks: [{ type: "thinking", text: "checking" }],
    };
    const previous = buildVisualTranscriptItems(
      [user, firstAnswer, secondUser, liveThinking],
      { active: true },
    );

    const grownThinking: Message = {
      ...liveThinking,
      blocks: [{ type: "thinking", text: "checking more" }],
    };
    const nextRaw = buildVisualTranscriptItems(
      [user, firstAnswer, secondUser, grownThinking],
      { active: true },
    );
    const next = reuseStableVisualTranscriptItems(previous, nextRaw);

    expect(next[0]).toBe(previous[0]);
    expect(next[1]).toBe(previous[1]);
    expect(next[2]).toBe(previous[2]);
    expect(next[3]).not.toBe(previous[3]);
  });

  it("preserves unchanged work entries inside a growing live work item", () => {
    const user = msg("user", "fix it", "2026-06-19T10:00:00.000Z");
    const toolUse: Message = {
      id: "tool-use",
      role: "assistant",
      timestamp: "2026-06-19T10:00:01.000Z",
      blocks: [{ type: "tool_use", toolName: "exec_command" }],
    };
    const toolResult: Message = {
      id: "tool-result",
      role: "tool",
      timestamp: "2026-06-19T10:00:02.000Z",
      blocks: [{ type: "tool_result", text: "first line" }],
    };
    const previous = buildVisualTranscriptItems([user, toolUse, toolResult], {
      active: true,
    });

    const grownToolResult: Message = {
      ...toolResult,
      blocks: [{ type: "tool_result", text: "first line\nsecond line" }],
    };
    const nextRaw = buildVisualTranscriptItems(
      [user, toolUse, grownToolResult],
      { active: true },
    );
    const next = reuseStableVisualTranscriptItems(previous, nextRaw);

    if (previous[1]?.kind !== "work" || next[1]?.kind !== "work") {
      throw new Error("expected live work items");
    }
    expect(next[1].entries[0]).toBe(previous[1].entries[0]);
    expect(next[1].entries[1]).not.toBe(previous[1].entries[1]);
  });

  it("does not reuse stale message accounting when a live turn completes", () => {
    const liveUsage: Message = {
      id: "usage-turn-1",
      role: "assistant",
      timestamp: "2026-09-10T10:00:02.000Z",
      tokensUsed: 100,
      tokenUsage: {
        input: 1_000,
        cachedInput: 900,
        cacheWriteInput: 0,
        output: 100,
        reasoningOutput: 10,
        total: 1_100,
      },
      model: "gpt-5.5",
      blocks: [{ type: "thinking", text: "working" }],
    };
    const completedUsage: Message = {
      ...liveUsage,
      tokensUsed: 320,
      tokenUsage: {
        input: 120_000,
        cachedInput: 110_000,
        cacheWriteInput: 0,
        output: 320,
        reasoningOutput: 80,
        total: 120_320,
      },
      model: "gpt-6-astra",
    };
    const previous = buildVisualTranscriptItems([liveUsage], { active: true });
    const nextRaw = buildVisualTranscriptItems([completedUsage], {
      active: false,
    });
    const next = reuseStableVisualTranscriptItems(previous, nextRaw);

    expect(next[0]).not.toBe(previous[0]);
    if (next[0]?.kind !== "message") throw new Error("expected message item");
    expect(next[0].message).toBe(completedUsage);
  });

  it("skips expensive signatures for unchanged message object references", () => {
    const user = msg("user", "profile this", "2026-06-19T10:00:00.000Z");
    const toolUse: Message = {
      id: "heavy-tool-use",
      role: "assistant",
      timestamp: "2026-06-19T10:00:01.000Z",
      blocks: [
        {
          type: "tool_use",
          toolName: "apply_patch",
          toolInput: {
            patch: "x".repeat(200_000),
          },
        },
      ],
    };
    const previous = buildVisualTranscriptItems([user, toolUse], {
      active: true,
    });
    const nextRaw = buildVisualTranscriptItems([user, toolUse], {
      active: true,
    });

    const stringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = ((value: unknown) => {
      stringifyCalls += 1;
      return stringify(value);
    }) as typeof JSON.stringify;
    let next: ReturnType<typeof buildVisualTranscriptItems>;
    try {
      next = reuseStableVisualTranscriptItems(previous, nextRaw);
    } finally {
      JSON.stringify = stringify;
    }

    expect(next![0]).toBe(previous[0]);
    expect(next![1]).toBe(previous[1]);
    expect(stringifyCalls).toBe(0);
  });
});

describe("updateVisualTranscriptItems", () => {
  it("keeps transcript rendering bounded to a coherent recent user window", () => {
    const messages: Message[] = [];
    for (let i = 0; i < 600; i += 1) {
      messages.push(
        msg(
          "user",
          `request ${i}`,
          `2026-06-19T10:${String(i % 60).padStart(2, "0")}:00.000Z`,
        ),
      );
      messages.push(
        msg(
          "assistant",
          `answer ${i}`,
          `2026-06-19T10:${String(i % 60).padStart(2, "0")}:01.000Z`,
        ),
      );
    }

    const window = visualTranscriptMessageWindow(messages, {
      minMessages: 100,
      minUserTurns: 2,
    });

    expect(window.totalMessageCount).toBe(1200);
    expect(window.hiddenMessageCount).toBe(1100);
    expect(window.messageIndexOffset).toBe(1100);
    expect(window.messages).toHaveLength(100);
    expect(window.messages[0]?.role).toBe("user");
    expect(window.messages.at(-2)?.role).toBe("user");
    expect(window.messages.at(-1)?.role).toBe("assistant");
  });

  it("extends the visible transcript window to include the last two user turns", () => {
    const messages: Message[] = [msg("user", "first")];
    for (let i = 0; i < 160; i += 1) {
      messages.push(msg("assistant", `tool ${i}`));
    }
    messages.push(msg("user", "latest"));
    messages.push(msg("assistant", "answer"));

    const window = visualTranscriptMessageWindow(messages, {
      minMessages: 30,
      minUserTurns: 2,
    });

    expect(window.messageIndexOffset).toBe(0);
    expect(window.messages[0]?.blocks[0]?.text).toBe("first");
    expect(window.messages.at(-2)?.blocks[0]?.text).toBe("latest");
  });

  it("bounds app-server history by canonical turn IDs when turns omit user rows", () => {
    const messages: Message[] = [];
    for (let turn = 0; turn < 40; turn += 1) {
      for (let item = 0; item < 100; item += 1) {
        messages.push({
          ...msg("assistant", `turn ${turn}, item ${item}`),
          turnId: `turn-${turn}`,
        });
      }
    }

    const window = visualTranscriptMessageWindow(messages, {
      minMessages: 100,
      minUserTurns: 2,
    });

    expect(window.messageIndexOffset).toBe(3800);
    expect(window.hiddenMessageCount).toBe(3800);
    expect(window.messages).toHaveLength(200);
    expect(new Set(window.messages.map((message) => message.turnId))).toEqual(
      new Set(["turn-38", "turn-39"]),
    );
  });

  it("retains the paused reader's rendered window while live rows append", () => {
    const previousMessages = Array.from({ length: 120 }, (_, index) => ({
      ...msg("assistant", `message ${index}`),
      id: `message-${index}`,
      turnId: `turn-${index}`,
    }));
    const previousWindow = visualTranscriptReaderWindow(previousMessages, {
      minMessages: 20,
      paused: false,
    });
    const nextMessages = [
      ...previousMessages.map((message) => ({ ...message })),
      ...Array.from({ length: 30 }, (_, index) => ({
        ...msg("assistant", `live ${index}`),
        id: `live-${index}`,
        turnId: `live-turn-${index}`,
      })),
    ];

    const pausedWindow = visualTranscriptReaderWindow(nextMessages, {
      minMessages: 20,
      paused: true,
      retainedStartMessage: previousWindow.messages[0],
    });

    expect(pausedWindow.messages[0]?.id).toBe(previousWindow.messages[0]?.id);
    expect(pausedWindow.messages).toHaveLength(50);
  });

  it("keeps canonical message indexes when updating a visible tail window", () => {
    const prefix = Array.from({ length: 50 }, (_, index) =>
      msg("assistant", `old ${index}`),
    );
    const user = msg("user", "fix it", "2026-06-19T10:00:00.000Z");
    const toolUse: Message = {
      id: "tool-use",
      role: "assistant",
      timestamp: "2026-06-19T10:00:12.000Z",
      blocks: [{ type: "tool_use", toolName: "exec_command" }],
    };
    const previousMessages = [...prefix, user, toolUse];
    const previousWindow = visualTranscriptMessageWindow(previousMessages, {
      minMessages: 2,
      minUserTurns: 1,
    });
    const previousItems = buildVisualTranscriptItems(previousWindow.messages, {
      active: true,
      messageIndexOffset: previousWindow.messageIndexOffset,
    });
    const toolResult: Message = {
      id: "tool-result",
      role: "tool",
      timestamp: "2026-06-19T10:00:13.000Z",
      blocks: [{ type: "tool_result", text: "ok" }],
    };
    const nextMessages = [...previousMessages, toolResult];
    const nextWindow = visualTranscriptMessageWindow(nextMessages, {
      minMessages: 2,
      minUserTurns: 1,
    });

    const next = updateVisualTranscriptItems({
      previousMessages: previousWindow.messages,
      previousItems,
      previousActive: true,
      messages: nextWindow.messages,
      active: true,
      messageIndexOffset: nextWindow.messageIndexOffset,
    });

    expect(next[0]?.messageIndex).toBe(50);
    expect(next[0]).toBe(previousItems[0]);
    expect(next[1]?.kind).toBe("work");
    if (next[1]?.kind !== "work") throw new Error("expected work item");
    expect(next[1].entries.map((entry) => entry.messageIndex)).toEqual([
      51, 52,
    ]);
  });

  it("rebuilds only from the affected tail user turn when a live message grows", () => {
    const firstUser = msg("user", "fix it", "2026-06-19T10:00:00.000Z");
    const firstAnswer = msg("assistant", "Done.", "2026-06-19T10:00:02.000Z");
    const secondUser = msg("user", "continue", "2026-06-19T10:00:10.000Z");
    const liveTool: Message = {
      id: "tool-use",
      role: "assistant",
      timestamp: "2026-06-19T10:00:12.000Z",
      blocks: [{ type: "tool_use", toolName: "exec_command" }],
    };
    const liveResult: Message = {
      id: "tool-result",
      role: "tool",
      timestamp: "2026-06-19T10:00:13.000Z",
      blocks: [{ type: "tool_result", text: "one" }],
    };
    const previousMessages = [
      firstUser,
      firstAnswer,
      secondUser,
      liveTool,
      liveResult,
    ];
    const previousItems = buildVisualTranscriptItems(previousMessages, {
      active: true,
    });
    const grownResult: Message = {
      ...liveResult,
      blocks: [{ type: "tool_result", text: "one\ntwo" }],
    };

    const next = updateVisualTranscriptItems({
      previousMessages,
      previousItems,
      previousActive: true,
      messages: [firstUser, firstAnswer, secondUser, liveTool, grownResult],
      active: true,
    });

    expect(next[0]).toBe(previousItems[0]);
    expect(next[1]).toBe(previousItems[1]);
    expect(next[2]).toBe(previousItems[2]);
    expect(next[3]).not.toBe(previousItems[3]);
    expect(next.map((item) => item.kind)).toEqual(
      buildVisualTranscriptItems(
        [firstUser, firstAnswer, secondUser, liveTool, grownResult],
        { active: true },
      ).map((item) => item.kind),
    );
  });

  for (const layout of [
    "started after request",
    "started before request",
    "turn identity",
  ] as const) {
    for (const active of [false, true]) {
      it(`keeps incremental work equivalent to a full projection after steering: ${layout}, active=${active}`, () => {
        const turnId = layout === "turn identity" ? "live-turn" : undefined;
        const request: Message = {
          ...msg("user", "Implement this"),
          id: "request",
          turnId,
        };
        const started: Message = {
          id: "started",
          role: "system",
          blocks: [{ type: "marker", text: "[Task started]" }],
        };
        const initial =
          layout === "turn identity"
            ? [request]
            : layout === "started before request"
              ? [started, request]
              : [request, started];
        const messages: Message[] = [
          ...initial,
          { ...msg("assistant", "Initial progress"), id: "progress", turnId },
          { id: "hidden-user", role: "user", blocks: [{ type: "goal" }] },
          {
            ...msg("user", "Also run tests"),
            id: "steer-1",
            intent: "steer",
            turnId,
          },
          { ...msg("assistant", "Running tests"), id: "after-steer-1", turnId },
          {
            id: "tool",
            role: "assistant",
            turnId,
            blocks: [
              { type: "tool_use", toolName: "exec_command", toolUseId: "tests" },
            ],
          },
          {
            ...msg("user", "Check the browser too"),
            id: "steer-2",
            intent: "steer",
            turnId,
          },
          { ...msg("assistant", "Browser checked"), id: "after-steer-2", turnId },
        ];
        let previousMessages: Message[] = [];
        let previousItems = buildVisualTranscriptItems(previousMessages, {
          active,
          messageIndexOffset: 100,
        });
        for (let length = 1; length <= messages.length; length++) {
          const current = messages.slice(0, length);
          const next = updateVisualTranscriptItems({
            previousMessages,
            previousItems,
            previousActive: active,
            messages: current,
            active,
            messageIndexOffset: 100,
            previousMessageIndexOffset: 100,
          });
          expect(next).toEqual(
            buildVisualTranscriptItems(current, {
              active,
              messageIndexOffset: 100,
            }),
          );
          previousMessages = current;
          previousItems = next;
        }
      });
    }
  }

  it("keeps legacy transcript windows on complete turns across multiple steering exchanges", () => {
    const messages: Message[] = [
      msg("user", "Previous request"),
      msg("assistant", "Previous answer"),
      { role: "system", blocks: [{ type: "marker", text: "[Task started]" }] },
      msg("user", "Current request"),
      msg("assistant", "Original work"),
      { ...msg("user", "First adjustment"), intent: "steer" },
      msg("assistant", "First progress"),
      { ...msg("user", "Second adjustment"), intent: "steer" },
      msg("assistant", "Latest progress"),
    ];
    const currentTurn = visualTranscriptMessageWindow(messages, {
      minMessages: 2,
      minUserTurns: 1,
    });
    expect(currentTurn.messages).toEqual(messages.slice(2));
    const twoTurns = visualTranscriptMessageWindow(messages, {
      minMessages: 2,
      minUserTurns: 2,
    });
    expect(twoTurns.messages).toEqual(messages);
  });

  it("keeps promptless legacy transcript windows bounded", () => {
    const messages = Array.from({ length: 500 }, (_, i) =>
      msg("assistant", `Output ${i}`),
    );
    const window = visualTranscriptMessageWindow(messages, {
      minMessages: 10,
      minUserTurns: 2,
    });
    expect(window.messages).toEqual(messages.slice(-10));
    expect(window.messageIndexOffset).toBe(490);
  });

  it("reindexes retained message objects when the history window's absolute offset changes", () => {
    const previousMessages = [
      msg("user", "First request"),
      msg("assistant", "First answer"),
      msg("user", "Current request"),
      msg("assistant", "Working"),
    ];
    const previousItems = buildVisualTranscriptItems(previousMessages, {
      active: true,
      messageIndexOffset: 100,
    });
    const messages = [...previousMessages, msg("assistant", "New output")];
    const next = updateVisualTranscriptItems({
      previousMessages,
      previousItems,
      previousActive: true,
      previousMessageIndexOffset: 100,
      messageIndexOffset: 200,
      messages,
      active: true,
    });
    expect(next).toEqual(
      buildVisualTranscriptItems(messages, {
        active: true,
        messageIndexOffset: 200,
      }),
    );
  });

  for (const canonical of [false, true]) {
    for (const active of [false, true]) {
      it(`keeps completed work when the next request follows a pending start: canonical=${canonical}, active=${active}`, () => {
        const turnId = canonical ? "previous-turn" : undefined;
        const messages: Message[] = [
          { ...msg("user", "Previous request"), id: "previous-request", turnId },
          {
            id: "previous-thinking",
            role: "assistant",
            turnId,
            blocks: [{ type: "thinking", text: "Previous work" }],
          },
          {
            ...msg("assistant", "Previous final answer"),
            id: "previous-answer",
            turnId,
          },
          {
            id: "pending-start",
            role: "system",
            turnId,
            blocks: [{ type: "marker", text: "[Task started]" }],
          },
          {
            ...msg("user", "Next request"),
            id: "next-request",
            turnId: canonical ? "next-turn" : undefined,
          },
          {
            id: "next-thinking",
            role: "assistant",
            turnId: canonical ? "next-turn" : undefined,
            blocks: [{ type: "thinking", text: "Next work" }],
          },
        ];
        let previousMessages: Message[] = [];
        let previousItems = buildVisualTranscriptItems(previousMessages, {
          active,
        });
        for (let length = 1; length <= messages.length; length++) {
          const current = messages.slice(0, length);
          const next = updateVisualTranscriptItems({
            previousMessages,
            previousItems,
            previousActive: active,
            messages: current,
            active,
          });
          expect(next).toEqual(buildVisualTranscriptItems(current, { active }));
          previousMessages = current;
          previousItems = next;
        }
      });
    }
  }

  it("retains a tool row's identity as its paired results arrive", () => {
    const tool: Message = {
      id: "tool-call",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "call",
          toolInput: { cmd: "cat example.ts" },
        },
      ],
    };
    const result = (id: string): Message => ({
      id,
      role: "user",
      blocks: [
        {
          type: "tool_result",
          toolUseId: "call",
          text: "Output arrived",
        },
      ],
    });
    const messages = [tool, result("result-1"), result("result-2")];
    const key = (length: number) => {
      const display = buildVisualWorkDisplayEntries(
        messages
          .slice(0, length)
          .map((message, messageIndex) => ({
            message,
            blocks: message.blocks,
            messageIndex,
          })),
      );
      const row = display.find((entry) => entry.entry.message.id === tool.id);
      expect(row).toBeDefined();
      return getVisualWorkDisplayEntryKey(row!);
    };
    expect(key(2)).toBe(key(1));
    expect(key(3)).toBe(key(1));
  });

  it("updates completion timestamps without replacing a streaming response scroll anchor", () => {
    const row = (timestamp: string, id?: string) => {
      const message = { ...msg("assistant", "progress", timestamp), id };
      const entry = { message, blocks: message.blocks, messageIndex: 2 };
      return { item: { kind: "message" as const, ...entry },
        key: getVisualWorkDisplayEntryKey(buildVisualWorkDisplayEntries([entry])[0]!) };
    };
    const start = "2026-03-01T10:00:00Z", done = "2026-03-01T10:00:02Z";
    const delta = row(start, "reply");
    const final = row(done, "reply");
    expect(final.key).toBe(delta.key);
    expect(row(done, "different").key).not.toBe(delta.key);
    expect(row(start).key).not.toBe(row(done).key);
    expect(reuseStableVisualTranscriptItems([delta.item], [final.item])[0]).toBe(final.item);
  });

  it("keeps an appended live steering message inside the open work round", () => {
    const user = msg("user", "validate externally", "2026-06-20T15:00:00.000Z");
    const taskStarted: Message = {
      role: "system",
      timestamp: "2026-06-20T15:00:01.000Z",
      blocks: [{ type: "marker", text: "[Task started]" }],
    };
    const progress = msg(
      "assistant",
      "One remaining cleanup.",
      "2026-06-20T15:09:39.000Z",
    );
    const previousMessages = [user, taskStarted, progress];
    const previousItems = buildVisualTranscriptItems(previousMessages, {
      active: true,
    });
    const steering = {
      ...msg("user", "also run tests", "2026-06-20T15:10:00.000Z"),
      intent: "steer" as const,
    };
    const toolUse: Message = {
      id: "test-tool-use",
      role: "assistant",
      timestamp: "2026-06-20T15:10:05.000Z",
      blocks: [{ type: "tool_use", toolName: "exec_command" }],
    };

    const next = updateVisualTranscriptItems({
      previousMessages,
      previousItems,
      previousActive: true,
      messages: [...previousMessages, steering, toolUse],
      active: true,
    });

    expect(next.map((item) => item.kind)).toEqual(["message", "work"]);
    if (next[1]?.kind !== "work") throw new Error("expected open work item");
    expect(
      next[1].entries.map((entry) => [
        entry.message.role,
        entry.message.intent,
        entry.blocks[0]?.text ?? entry.blocks[0]?.type,
      ]),
    ).toEqual([
      ["system", undefined, "[Task started]"],
      ["assistant", undefined, "One remaining cleanup."],
      ["user", "steer", "also run tests"],
      ["assistant", undefined, "tool_use"],
    ]);
  });

  it("reclassifies preceding live progress when an active steering row is appended", () => {
    const user = msg(
      "user",
      "build fixture coverage",
      "2026-07-02T10:00:00.000Z",
    );
    const taskStarted: Message = {
      role: "system",
      timestamp: "2026-07-02T10:00:01.000Z",
      blocks: [{ type: "marker", text: "[Task started]" }],
    };
    const progress = msg(
      "assistant",
      "I’m building the fixture set around visible final outcomes.",
      "2026-07-02T10:00:05.000Z",
    );
    const previousMessages = [user, taskStarted, progress];
    const stalePreviousItems = buildVisualTranscriptItems(previousMessages);
    expect(stalePreviousItems.map((item) => item.kind)).toEqual([
      "message",
      "message",
    ]);

    const steering = {
      ...msg("user", "hey dude what the heck", "2026-07-02T10:00:06.000Z"),
      intent: "steer" as const,
    };
    const thinking: Message = {
      role: "assistant",
      timestamp: "2026-07-02T10:00:07.000Z",
      blocks: [
        { type: "thinking", text: "Exploring MaterialX implementation" },
      ],
    };

    const next = updateVisualTranscriptItems({
      previousMessages,
      previousItems: stalePreviousItems,
      previousActive: true,
      messages: [...previousMessages, steering, thinking],
      active: true,
    });

    expect(next.map((item) => item.kind)).toEqual(["message", "work"]);
    if (next[1]?.kind !== "work") throw new Error("expected active work item");
    expect(visualWorkSummary(next[1].entries)).toMatchObject({
      steerings: 1,
    });
    expect(
      next[1].entries.map((entry) => [
        entry.message.role,
        entry.message.intent,
        entry.blocks[0]?.text ?? entry.blocks[0]?.type,
      ]),
    ).toEqual([
      ["system", undefined, "[Task started]"],
      [
        "assistant",
        undefined,
        "I’m building the fixture set around visible final outcomes.",
      ],
      ["user", "steer", "hey dude what the heck"],
      ["assistant", undefined, "Exploring MaterialX implementation"],
    ]);
  });

  it("keeps steering folded when the optimistic row is replaced by a canonical live row", () => {
    const user = msg(
      "user",
      "build fixture coverage",
      "2026-07-02T10:00:00.000Z",
    );
    user.id = "user-1";
    const progress = msg(
      "assistant",
      "I’m building the fixture set around visible final outcomes.",
      "2026-07-02T10:00:05.000Z",
    );
    progress.id = "progress-1";
    const taskStarted: Message = {
      id: "task-started",
      role: "system",
      timestamp: "2026-07-02T10:00:01.000Z",
      blocks: [{ type: "marker", text: "[Task started]" }],
    };
    const optimisticSteer = msg(
      "user",
      "hey dude what the heck",
      "2026-07-02T10:00:06.000Z",
    );
    optimisticSteer.id = "codex-optimistic-user-steer-local";
    optimisticSteer.intent = "steer";
    const thinking: Message = {
      id: "thinking-1",
      role: "assistant",
      timestamp: "2026-07-02T10:00:07.000Z",
      blocks: [
        { type: "thinking", text: "Exploring MaterialX implementation" },
      ],
    };
    const previousMessages = [
      user,
      taskStarted,
      progress,
      optimisticSteer,
      thinking,
    ];
    const previousItems = buildVisualTranscriptItems(previousMessages, {
      active: true,
    });
    expect(previousItems.map((item) => item.kind)).toEqual(["message", "work"]);

    const canonicalSteer = msg(
      "user",
      "hey dude what the heck",
      "2026-07-02T10:00:06.500Z",
    );
    canonicalSteer.id = "canonical-steer";
    canonicalSteer.intent = "steer";
    const nextThinking: Message = {
      ...thinking,
      blocks: [
        { type: "thinking", text: "Exploring MaterialX implementation" },
      ],
    };
    const next = updateVisualTranscriptItems({
      previousMessages,
      previousItems,
      previousActive: true,
      messages: [user, taskStarted, progress, canonicalSteer, nextThinking],
      active: true,
    });

    expect(next.map((item) => item.kind)).toEqual(["message", "work"]);
    if (next[1]?.kind !== "work") throw new Error("expected active work item");
    expect(visualWorkSummary(next[1].entries)).toMatchObject({
      steerings: 1,
    });
    expect(
      next[1].entries.map((entry) => [
        entry.message.role,
        entry.message.intent,
        entry.blocks[0]?.text ?? entry.blocks[0]?.type,
      ]),
    ).toEqual([
      ["system", undefined, "[Task started]"],
      [
        "assistant",
        undefined,
        "I’m building the fixture set around visible final outcomes.",
      ],
      ["user", "steer", "hey dude what the heck"],
      ["assistant", undefined, "Exploring MaterialX implementation"],
    ]);
  });

  it("keeps a normal live follow-up after a completed turn out of steering", () => {
    const firstUser = msg("user", "fix the layout", "2026-07-06T10:00:00.000Z");
    const taskStarted: Message = {
      role: "system",
      timestamp: "2026-07-06T10:00:01.000Z",
      blocks: [{ type: "marker", text: "[Task started]" }],
    };
    const finalAnswer = msg("assistant", "Done.", "2026-07-06T10:00:10.000Z");
    const secondUser = msg("user", "now commit it", "2026-07-06T10:00:20.000Z");
    secondUser.id = "codex-optimistic-user-normal";
    const nextThinking: Message = {
      role: "assistant",
      timestamp: "2026-07-06T10:00:21.000Z",
      blocks: [{ type: "thinking", text: "Preparing commit" }],
    };

    const items = buildVisualTranscriptItems(
      [firstUser, taskStarted, finalAnswer, secondUser, nextThinking],
      { active: true },
    );

    expect(items.map((item) => item.kind)).toEqual([
      "message",
      "message",
      "message",
      "work",
    ]);
    const followUp = items[2];
    if (followUp?.kind !== "message") throw new Error("expected follow-up");
    expect(followUp.message.role).toBe("user");
    expect(followUp.message.intent).toBeUndefined();
    expect(
      visualWorkSummary(items[3]?.kind === "work" ? items[3].entries : []),
    ).toMatchObject({
      steerings: 0,
    });
  });

  it("appends a new user turn without remaking earlier transcript items", () => {
    const firstUser = msg("user", "fix it", "2026-06-19T10:00:00.000Z");
    const firstAnswer = msg("assistant", "Done.", "2026-06-19T10:00:02.000Z");
    const previousMessages = [firstUser, firstAnswer];
    const previousItems = buildVisualTranscriptItems(previousMessages);
    const secondUser = msg("user", "continue", "2026-06-19T10:00:10.000Z");

    const next = updateVisualTranscriptItems({
      previousMessages,
      previousItems,
      previousActive: false,
      messages: [firstUser, firstAnswer, secondUser],
      active: false,
    });

    expect(next[0]).toBe(previousItems[0]);
    expect(next[1]).toBe(previousItems[1]);
    expect(next[2]).toMatchObject({
      kind: "message",
      message: secondUser,
      messageIndex: 2,
    });
  });
});

describe("withoutDuplicateOptimisticUserMessages", () => {
  it("replaces a local optimistic user row with the canonical transcript row", () => {
    const optimistic: Message = {
      id: "codex-optimistic-user-local",
      role: "user",
      timestamp: "2026-06-19T10:00:00.000Z",
      blocks: [{ type: "text", text: "commit this please" }],
    };
    const canonical = msg(
      "user",
      "commit this please",
      "2026-06-19T10:00:01.000Z",
    );

    expect(
      withoutDuplicateOptimisticUserMessages([optimistic, canonical]),
    ).toEqual([canonical]);
  });

  it("keeps intentionally repeated canonical user messages", () => {
    const first = msg("user", "again", "2026-06-19T10:00:00.000Z");
    const second = msg("user", "again", "2026-06-19T10:00:01.000Z");

    expect(withoutDuplicateOptimisticUserMessages([first, second])).toEqual([
      first,
      second,
    ]);
  });
});

describe("mergeVisualSessionMessages", () => {
  it("preserves repeated steering sends and acknowledges them one at a time", () => {
    const user: Message = { id: "user", role: "user", turnId: "turn", blocks: [{ type: "text", text: "work" }] };
    const anchor: Message = { id: "anchor", role: "assistant", turnId: "turn", blocks: [{ type: "thinking", text: "working" }] };
    const first: Message = { id: "codex-optimistic-user-steer-first", role: "user", intent: "steer", turnId: "turn", optimisticAfterMessageId: "anchor", optimisticAfterMessageIndex: 1, blocks: [{ type: "text", text: "continue" }] };
    const second: Message = { ...first, id: "codex-optimistic-user-steer-second" };
    const canonicalFirst: Message = { id: "canonical-first", role: "user", intent: "steer", turnId: "turn", blocks: first.blocks };
    const canonicalSecond: Message = { ...canonicalFirst, id: "canonical-second" };
    const ids = (messages: Message[]) => messages.map(message => message.id);
    expect(ids(mergeVisualSessionMessages([user, anchor], [first]))).toEqual(["user", "anchor", first.id]);
    expect(ids(mergeVisualSessionMessages([user, anchor], [first, second]))).toEqual(["user", "anchor", first.id, second.id]);
    expect(ids(mergeVisualSessionMessages([user, anchor, canonicalFirst], [first, second]))).toEqual(["user", "anchor", canonicalFirst.id, second.id]);
    expect(hasCanonicalUserMessageMatchingOptimistic([user, anchor, canonicalFirst], first, [first, second])).toBe(true);
    expect(hasCanonicalUserMessageMatchingOptimistic([user, anchor, canonicalFirst], second, [first, second])).toBe(false);
    expect(ids(mergeVisualSessionMessages([user, anchor, canonicalFirst, canonicalSecond], [first, second]))).toEqual(["user", "anchor", canonicalFirst.id, canonicalSecond.id]);
    const canonical = [user, anchor, canonicalFirst, canonicalSecond];
    expect(buildVisualTranscriptItems(mergeVisualSessionMessages(canonical, [first, second]), { active: true }))
      .toEqual(buildVisualTranscriptItems(canonical, { active: true }));
  });

  it("does not acknowledge a queued request with an older identical message after pagination", () => {
    const old: Message = { id: "old", role: "user", blocks: [{ type: "text", text: "continue" }] };
    const anchor: Message = { id: "anchor", role: "assistant", blocks: [{ type: "text", text: "prior answer" }] };
    const pending: Message = { id: "codex-optimistic-user-next", role: "user", optimisticAfterMessageId: "anchor", optimisticAfterMessageIndex: 0, blocks: old.blocks };
    const prefix = [msg("user", "older"), msg("assistant", "older answer")];
    const history = [...prefix, old, anchor];
    expect(mergeVisualSessionMessages(history, [pending]).map(message => message.id)).toEqual([...history.map(message => message.id), pending.id]);
  });

  it("reuses canonical history when there are no optimistic overlays", () => {
    const messages = [msg("user", "hello"), msg("assistant", "world")];

    expect(mergeVisualSessionMessages(messages, [])).toBe(messages);
  });

  it("keeps a new optimistic turn after late prior-turn output", () => {
    const before = msg("assistant", "before", "2026-06-19T10:00:00.000Z");
    before.id = "before";
    const liveAssistant = msg(
      "assistant",
      "working",
      "2026-06-19T10:00:02.000Z",
    );
    const optimistic: Message = {
      id: "codex-optimistic-user-queued",
      role: "user",
      timestamp: "2026-06-19T10:00:01.000Z",
      optimisticAfterMessageId: "before",
      optimisticAfterMessageIndex: 0,
      blocks: [{ type: "text", text: "queued follow-up" }],
    };

    expect(
      mergeVisualSessionMessages([before, liveAssistant], [optimistic]).map(
        (message) => message.blocks[0]?.text,
      ),
    ).toEqual(["before", "working", "queued follow-up"]);
  });

  it("keeps steering at its send-time anchor while later live output arrives", () => {
    const before = msg("assistant", "before", "2026-06-19T10:00:00.000Z");
    before.id = "before";
    const liveAssistant = msg(
      "assistant",
      "working",
      "2026-06-19T10:00:02.000Z",
    );
    const optimistic: Message = {
      id: "codex-optimistic-user-steer",
      role: "user",
      timestamp: "2026-06-19T10:00:01.000Z",
      intent: "steer",
      optimisticAfterMessageId: "before",
      optimisticAfterMessageIndex: 0,
      blocks: [{ type: "text", text: "change course" }],
    };

    expect(
      mergeVisualSessionMessages([before, liveAssistant], [optimistic]).map(
        (message) => message.blocks[0]?.text,
      ),
    ).toEqual(["before", "change course", "working"]);
  });

  it("keeps a dequeued user row after a late-reconciled prior-turn reply", () => {
    const anchor = msg("assistant", "prior progress");
    anchor.id = "prior-progress";
    anchor.turnId = "prior-turn";
    const priorFinal = msg("assistant", "prior turn done");
    priorFinal.turnId = "prior-turn";
    const newTurnAssistant = msg("assistant", "starting queued work");
    newTurnAssistant.turnId = "new-turn";
    const dequeued: Message = {
      id: "codex-optimistic-user-dequeued",
      role: "user",
      turnId: "new-turn",
      optimisticAfterMessageId: "prior-progress",
      optimisticAfterMessageIndex: 0,
      blocks: [{ type: "text", text: "queued follow-up" }],
    };

    expect(
      mergeVisualSessionMessages(
        [anchor, priorFinal, newTurnAssistant],
        [dequeued],
      ).map((message) => message.blocks[0]?.text),
    ).toEqual([
      "prior progress",
      "prior turn done",
      "queued follow-up",
      "starting queued work",
    ]);
  });

  it("keeps steering at its explicit position inside the active turn", () => {
    const first = msg("assistant", "initial work");
    first.id = "initial-work";
    first.turnId = "active-turn";
    const anchor = msg("assistant", "latest progress");
    anchor.id = "latest-progress";
    anchor.turnId = "active-turn";
    const steering: Message = {
      id: "codex-optimistic-user-steer",
      role: "user",
      turnId: "active-turn",
      intent: "steer",
      optimisticAfterMessageId: "latest-progress",
      optimisticAfterMessageIndex: 1,
      blocks: [{ type: "text", text: "steer this" }],
    };

    expect(
      mergeVisualSessionMessages([first, anchor], [steering]).map(
        (message) => message.blocks[0]?.text,
      ),
    ).toEqual(["initial work", "latest progress", "steer this"]);
  });

  it("does not timestamp-sort new optimistic user rows above older app-server rows", () => {
    const priorUser = msg("user", "older request", "2026-06-19T09:59:00.000Z");
    priorUser.id = "prior-user";
    const priorAssistant = msg("assistant", "older reply");
    priorAssistant.id = "prior-assistant";
    const optimistic: Message = {
      id: "codex-optimistic-user-latest",
      role: "user",
      timestamp: "2026-06-19T10:00:01.000Z",
      optimisticAfterMessageId: "prior-assistant",
      optimisticAfterMessageIndex: 1,
      blocks: [{ type: "text", text: "latest request" }],
    };

    expect(
      mergeVisualSessionMessages([priorUser, priorAssistant], [optimistic]).map(
        (message) => message.blocks[0]?.text,
      ),
    ).toEqual(["older request", "older reply", "latest request"]);
  });

  it("does not replace a new optimistic reply with identical text from an older turn", () => {
    const priorUser = msg("user", "yes", "2026-06-19T09:59:00.000Z");
    priorUser.id = "prior-user";
    const priorAssistant = msg(
      "assistant",
      "Should I continue?",
      "2026-06-19T10:00:00.000Z",
    );
    priorAssistant.id = "prior-assistant";
    const optimistic: Message = {
      id: "codex-optimistic-user-latest",
      role: "user",
      timestamp: "2026-06-19T10:00:01.000Z",
      optimisticAfterMessageId: "prior-assistant",
      optimisticAfterMessageIndex: 1,
      blocks: [{ type: "text", text: "yes" }],
    };

    expect(
      mergeVisualSessionMessages([priorUser, priorAssistant], [optimistic]).map(
        (message) => message.id,
      ),
    ).toEqual(["prior-user", "prior-assistant", "codex-optimistic-user-latest"]);
  });

  it("drops optimistic rows when matching canonical user rows arrive", () => {
    const optimistic: Message = {
      id: "codex-optimistic-user-steer",
      role: "user",
      timestamp: "2026-06-19T10:00:01.000Z",
      intent: "steer",
      blocks: [{ type: "text", text: "steer this" }],
    };
    const canonical = msg("user", "steer this", "2026-06-19T10:00:02.000Z");

    expect(mergeVisualSessionMessages([canonical], [optimistic])).toEqual([
      { ...canonical, intent: "steer" },
    ]);
  });

  it("matches optimistic image sends to canonical app-server user rows", () => {
    const optimistic: Message = {
      id: "codex-optimistic-user-image",
      role: "user",
      timestamp: "2026-06-19T10:00:01.000Z",
      blocks: [
        {
          type: "media",
          mediaKind: "image",
          path: "/tmp/codex-clipboard.png",
          title: "codex-clipboard.png",
          alt: "codex-clipboard.png",
          mimeType: "image/png",
          hasAlpha: false,
        },
        {
          type: "text",
          text: "Seems we can still end up with this wrong shape:",
        },
      ],
    };
    const canonical: Message = {
      id: "codex-user-user-1",
      role: "user",
      timestamp: "2026-06-19T10:00:02.000Z",
      blocks: [
        {
          type: "media",
          mediaKind: "image",
          path: "/tmp/codex-clipboard.png",
          title: "Image",
          alt: "Image",
        },
        {
          type: "text",
          text: "Seems we can still end up with this wrong shape:",
        },
      ],
    };

    expect(mergeVisualSessionMessages([canonical], [optimistic])).toEqual([
      canonical,
    ]);
  });
});

describe("visualTranscriptTailKey", () => {
  it("does not walk deep history to identify a tail-only update", () => {
    const messages = Array.from({ length: 10_000 }, (_, index) =>
      msg("assistant", `old ${index}`),
    );
    Object.defineProperty(messages, 0, {
      get() {
        throw new Error("tail key walked old history");
      },
    });

    expect(() => visualTranscriptTailKey(messages)).not.toThrow();
    expect(visualTranscriptTailKey(messages)).toContain("10000");
  });
});

describe("visualMessageTurnIndexes", () => {
  it("maps every normalized message to its containing user turn", () => {
    expect(
      visualMessageTurnIndexes([
        msg("system", "startup"),
        msg("user", "first"),
        msg("assistant", "working"),
        msg("tool", "result"),
        msg("user", "second"),
        msg("assistant", "done"),
      ]),
    ).toEqual([0, 0, 0, 0, 1, 1]);
  });
});

describe("applyVisualTranscriptDeltaPatches", () => {
  it("a streaming tail patch does not index every historical message", () => {
    let reads = 0;
    const history = Array.from({ length: 10_000 }, (_, i) => ({
      ...msg("assistant", "previous"),
      get id() { reads++; return String(i); },
    }));
    const next = applyVisualTranscriptDeltaPatches(history, [{
      id: "9999", role: "assistant", type: "text", delta: " more",
    }]);
    expect(next.at(-1)?.blocks[0]?.text).toBe("previous more");
    expect(next[0]).toBe(history[0]);
    expect(reads).toBeLessThan(10);
  });

  it("coalesces streamed deltas and preserves untouched message identities", () => {
    const existing = msg("user", "run tests", "2026-06-21T20:00:00.000Z");
    existing.id = "user-1";
    const messages = [existing];

    const next = applyVisualTranscriptDeltaPatches(messages, [
      {
        id: "codex-agent-item-1",
        role: "assistant",
        type: "text",
        delta: "First",
        timestamp: "2026-06-21T20:00:01.000Z",
        turnId: "turn-1",
      },
      {
        id: "codex-agent-item-1",
        role: "assistant",
        type: "text",
        delta: " second",
        timestamp: "2026-06-21T20:00:02.000Z",
        turnId: "turn-1",
      },
      {
        id: "codex-output-call-1",
        role: "tool",
        type: "tool_result",
        delta: "stdout",
        blockFields: {
          toolName: "exec_command",
          toolUseId: "call-1",
          streaming: true,
        },
        timestamp: "2026-06-21T20:00:03.000Z",
      },
      {
        id: "codex-output-call-1",
        role: "tool",
        type: "tool_result",
        delta: " chunk",
        blockFields: {
          toolName: "exec_command",
          toolUseId: "call-1",
          streaming: true,
        },
        timestamp: "2026-06-21T20:00:04.000Z",
      },
    ]);

    expect(next[0]).toBe(existing);
    expect(next[1]).toMatchObject({
      id: "codex-agent-item-1",
      role: "assistant",
      turnId: "turn-1",
      blocks: [{ type: "text", text: "First second" }],
    });
    expect(next[2]).toMatchObject({
      id: "codex-output-call-1",
      role: "tool",
      blocks: [
        {
          type: "tool_result",
          text: "stdout chunk",
          toolName: "exec_command",
          toolUseId: "call-1",
          streaming: true,
        },
      ],
    });
  });

  it("keeps repeatedly appended live tool output bounded while preserving its head and tail", () => {
    const first = applyVisualTranscriptDeltaPatches(
      [],
      [
        {
          id: "codex-output-call-1",
          role: "tool",
          type: "tool_result",
          delta: `start:${"a".repeat(200)}`,
          blockFields: { streaming: true },
          timestamp: "2026-09-02T09:00:00.000Z",
          maxTextChars: 96,
        },
      ],
    );
    const next = applyVisualTranscriptDeltaPatches(first, [
      {
        id: "codex-output-call-1",
        role: "tool",
        type: "tool_result",
        delta: `${"b".repeat(200)}:end`,
        blockFields: { streaming: true },
        timestamp: "2026-09-02T09:00:01.000Z",
        maxTextChars: 96,
      },
    ]);
    const text = next[0]?.blocks[0]?.text ?? "";

    expect(text).toHaveLength(96);
    expect(text).toStartWith("start:");
    expect(text).toContain("output truncated for display");
    expect(text).toEndWith(":end");
  });
});

describe("cleanVisualToolResultText", () => {
  it("strips Codex command chunk metadata and keeps the command output", () => {
    expect(
      cleanVisualToolResultText(
        "Chunk ID: 5f747b Wall time: 0.0000 seconds Process exited with code 0 Original token count: 538 Output: src/App.svelte | 2 +-",
      ),
    ).toEqual({
      title: "Command output",
      body: "src/App.svelte | 2 +-",
      wrappedCodexChunk: true,
      wallTimeSeconds: 0,
      exitCode: 0,
      originalTokenCount: 538,
    });
  });

  it("strips Codex running process poll metadata and keeps observed output", () => {
    expect(
      cleanVisualToolResultText(
        "Chunk ID: b96e6e\nWall time: 30.0028 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n450/700\n",
      ),
    ).toEqual({
      title: "Process output",
      body: "450/700",
      wrappedCodexChunk: true,
      wallTimeSeconds: 30.0028,
      originalTokenCount: 2,
      processRunning: true,
      processSessionId: 55249,
    });
  });

  it("summarizes write_stdin polls as read-log rows", () => {
    expect(
      visualObservedProcessOutput(
        {
          type: "tool_use",
          toolName: "write_stdin",
          toolInput: {
            session_id: 55249,
            chars: "",
            yield_time_ms: 30000,
          },
        },
        {
          type: "tool_result",
          toolName: "write_stdin",
          text: "Chunk ID: 07acea\nWall time: 30.0019 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n500/700\n",
        },
      ),
    ).toEqual({
      title: "Read logs",
      preview: "500/700",
      processSessionId: 55249,
      wallTimeSeconds: 30.0019,
    });
  });

  it("keeps unchanged process log output classified across rebuilt work entries", () => {
    let outputReads = 0;
    const tool = { type: "tool_use" as const, toolName: "write_stdin", toolUseId: "poll" };
    const output = `Chunk ID: poll\nWall time: 1 seconds\nProcess running with session ID 12\nOutput:\n${"progress\n".repeat(3000)}`;
    const result = {
      type: "tool_result" as const,
      toolName: "write_stdin",
      toolUseId: "poll",
      get text() {
        outputReads += 1;
        return output;
      },
    };
    const entries = [
      { message: { role: "assistant", blocks: [tool] }, blocks: [tool], messageIndex: 0 },
      { message: { role: "tool", blocks: [result] }, blocks: [result], messageIndex: 1 },
    ];
    const before = buildVisualWorkDisplayEntries(entries);
    expect(before).toHaveLength(1);
    expect(before[0]?.entry.blocks[0]).toBe(result);
    const reads = outputReads;
    const after = buildVisualWorkDisplayEntries([...entries]);
    expect(after[0]?.entry.blocks[0]).toBe(result);
    expect(outputReads).toBe(reads);

    const empty = { ...result, text: "Chunk ID: poll\nWall time: 1 seconds\nProcess running with session ID 12\nOutput: \n" };
    const next = buildVisualWorkDisplayEntries([
      entries[0]!,
      { message: { role: "tool", blocks: [empty] }, blocks: [empty], messageIndex: 1 },
    ]);
    expect(next[0]?.entry.blocks[0]).toBe(tool);
  });

  it("shares captured output accounting between file preview and artifact summary", () => {
    let outputReads = 0;
    const tool = { type: "tool_use" as const, toolName: "exec_command", toolInput: { cmd: "cat /tmp/example.txt" } };
    const source = `Chunk ID: sample\nWall time: 2 seconds\nProcess exited with code 0\nOriginal token count: 6\nOutput:\nalpha\nbeta`;
    const result = {
      type: "tool_result" as const,
      get text() {
        outputReads += 1;
        return source;
      },
    };
    const file = visualToolReadResultPreview(tool, result);
    expect(file).toMatchObject({ body: "alpha\nbeta", lineCount: 2, tokenCount: 6 });
    const reads = outputReads;
    expect(visualToolArtifactContentPreview(tool, result)).toEqual(file);
    expect(outputReads).toBe(reads);
    expect(visualToolArtifactContentPreview(tool, { ...result, text: "gamma" }))
      .toMatchObject({ body: "gamma", lineCount: 1 });
  });

  it("renders empty successful Codex command chunks as a quiet completion", () => {
    expect(
      cleanVisualToolResultText(
        "Chunk ID: ddaf07 Wall time: 0.0000 seconds Process exited with code 0 Original token count: 0 Output:",
      ),
    ).toEqual({
      title: "Command completed",
      body: "",
      wrappedCodexChunk: true,
      wallTimeSeconds: 0,
      exitCode: 0,
      originalTokenCount: 0,
    });
  });

  it("renders non-zero Codex command chunks as failed without exposing raw exit copy", () => {
    expect(
      cleanVisualToolResultText(
        "Chunk ID: abc123 Wall time: 0.4210 seconds Process exited with code 2 Original token count: 4 Output:",
      ),
    ).toEqual({
      title: "Command failed",
      body: "",
      wrappedCodexChunk: true,
      wallTimeSeconds: 0.421,
      exitCode: 2,
      originalTokenCount: 4,
    });
  });

  it("strips plain command result metadata and keeps the output", () => {
    expect(
      cleanVisualToolResultText(
        "Exit code: 0\nWall time: 0.25 seconds\nOutput:\nrestored prior state prefs shape for repro",
      ),
    ).toEqual({
      title: "Command output",
      body: "restored prior state prefs shape for repro",
      wrappedCodexChunk: true,
      wallTimeSeconds: 0.25,
      exitCode: 0,
      originalTokenCount: undefined,
    });
  });

  it("strips script command result metadata and nested command output", () => {
    expect(
      cleanVisualToolResultText(
        'Script completed\nWall time 0.0 seconds\nOutput:\n\n{"chunk_id":"3330f2","wall_time_seconds":14.798036375,"exit_code":0,"original_token_count":171,"output":"\\nRunning 1 test using 1 worker\\n  1 passed (14.0s)\\n"}',
      ),
    ).toEqual({
      title: "Command output",
      body: "Running 1 test using 1 worker\n  1 passed (14.0s)",
      wrappedCodexChunk: true,
      wallTimeSeconds: 14.798036375,
      exitCode: 0,
      originalTokenCount: 171,
    });
  });

  it("strips script running process metadata and keeps the session id", () => {
    expect(
      cleanVisualToolResultText(
        "Script completed\nWall time 16.5 seconds\nOutput:\nRunning 49 tests using 3 workers\nSESSION_ID=10233",
      ),
    ).toEqual({
      title: "Process output",
      body: "Running 49 tests using 3 workers\nSESSION_ID=10233",
      wrappedCodexChunk: true,
      wallTimeSeconds: 16.5,
      processRunning: true,
      processSessionId: 10233,
    });
  });

  it("leaves ordinary tool results alone", () => {
    expect(cleanVisualToolResultText("tests passed")).toEqual({
      title: "Tool result",
      body: "tests passed",
      wrappedCodexChunk: false,
    });
  });
});

describe("visualToolReadResultPreview", () => {
  it("keeps the normalized output for file, directory, and log reads", () => {
    const result = {
      type: "tool_result",
      text: "Chunk ID: read\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\nfirst line\nsecond line",
    };

    expect(
      visualToolReadResultPreview(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "sed -n '1,2p' src/app.ts" },
        },
        result,
      ),
    ).toEqual({
      title: "Read app.ts:1-2",
      body: "first line\nsecond line",
      lineCount: 2,
    });
    expect(
      visualToolReadResultPreview(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "ls -lah && find . -maxdepth 2 -type f | sort" },
        },
        result,
      ),
    ).toEqual({
      title: "Read directory .",
      body: "first line\nsecond line",
      lineCount: 2,
    });
    expect(
      visualToolReadResultPreview(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "tail -n 80 logs/treetop.log" },
        },
        result,
      ),
    ).toEqual({
      title: "Read logs treetop.log last 80",
      body: "first line\nsecond line",
      lineCount: 2,
    });
    expect(
      visualToolReadResultPreview(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "bun test src/app.ts" },
        },
        result,
      ),
    ).toBeUndefined();
  });

  it("measures single-file search output for artifact accounting", () => {
    expect(
      visualToolArtifactContentPreview(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "rg -n render src/app.ts" },
        },
        {
          type: "tool_result",
          text: "Chunk ID: search\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 8\nOutput:\n10:render();\n24:render();",
        },
      ),
    ).toEqual({
      title: 'Search app.ts for "render"',
      body: "10:render();\n24:render();",
      lineCount: 2,
      tokenCount: 8,
    });
  });
});

describe("visualThinkingSummary", () => {
  it("only treats thinking with detail beyond its title as expandable", () => {
    expect(
      visualThinkingHasExpandableBody("**Testing tmux client build**"),
    ).toBe(false);
    expect(
      visualThinkingHasExpandableBody(
        "**Testing tmux client build**\nRunning the smoke test against the rebuilt client.",
      ),
    ).toBe(true);
    expect(
      visualThinkingHasExpandableBody(
        "This single line is intentionally much longer than the concise thinking title limit so its complete content remains available in the expandable reasoning body.",
      ),
    ).toBe(true);
  });

  it("removes duplicated thinking labels and markdown title wrappers", () => {
    expect(
      visualThinkingSummary(
        "thinking **Exploring response options**\nI am checking the transcript rows.",
      ),
    ).toEqual({
      title: "Exploring response options",
      body: "I am checking the transcript rows.",
    });
  });

  it("removes markdown title wrappers from single-line thinking summaries", () => {
    expect(
      visualThinkingSummary("**Extracting PLY scores and visuals**"),
    ).toEqual({
      title: "Extracting PLY scores and visuals",
      body: "",
    });
  });

  it("joins adjacent markdown title fragments into one readable title", () => {
    expect(
      visualThinkingSummary(
        "**Refactoring narration fragment projection for cut mode****Verifying fragment merging and render order**",
      ),
    ).toEqual({
      title:
        "Refactoring narration fragment projection for cut mode, Verifying fragment merging and render order",
      body: "",
    });
  });

  it("joins separated markdown title fragments into one readable title", () => {
    expect(
      visualThinkingSummary(
        "**Refactoring narration fragment projection for cut mode**\n\n**Verifying fragment merging and render order**",
      ),
    ).toEqual({
      title:
        "Refactoring narration fragment projection for cut mode, Verifying fragment merging and render order",
      body: "",
    });
  });
});

describe("visual tool payload display helpers", () => {
  it("shows command approval decisions as concise badges", () => {
    expect(
      visualToolApprovalBadge({
        type: "tool_use",
        toolName: "exec_command",
        approvalDecision: "approved",
        approvalPolicy: "on-request",
        sandboxPolicy: "workspace-write",
      }),
    ).toEqual({
      label: "approved by you",
      title:
        "Approval policy: on-request\nDecision: approved\nSandbox: workspace-write",
      tone: "approved",
    });

    expect(
      visualToolApprovalBadge({
        type: "tool_use",
        toolName: "exec_command",
        approvalPolicy: "never",
        sandboxPolicy: "danger-full-access",
      }),
    ).toBeUndefined();
  });

  it("keeps collapsed exec_command previews readable while expanded payloads stay complete", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "bun test packages/ui/test/last-user-message.test.ts",
        workdir: "/Users/jordan/git/supergit",
        yield_time_ms: 1000,
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Run Bun tests last-user-message.test.ts",
    );
    expect(visualToolCallPayloadLanguage(block)).toBe("json");
    expect(visualToolCallPayloadText(block)).toContain(
      '"workdir": "/Users/jordan/git/supergit"',
    );
  });

  it("keeps Claude Bash commands readable while preserving the full payload", () => {
    const block = {
      type: "tool_use",
      toolName: "Bash",
      toolInput: {
        command: "npm test",
        description: "run focused tests",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Run npm tests");
    expect(visualToolCallPayloadText(block)).toContain(
      '"description": "run focused tests"',
    );
  });

  it("summarizes common package, runtime, remote, container, Cargo, and git commands", () => {
    const preview = (cmd: string) =>
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd },
      });

    expect(preview("npm view json-render name version --json")).toBe(
      "Inspect npm package json-render",
    );
    expect(preview("npm install lodash")).toBe("Install npm package lodash");
    expect(preview("npx playwright install chromium")).toBe(
      "Install Playwright browser chromium",
    );
    expect(preview("node -v && npm -v")).toBe("Check Node version");
    expect(preview("node -p \"require.resolve('pkg')\"")).toBe(
      "require.resolve('pkg')",
    );
    expect(preview("npx tsx --test packages/example.test.ts")).toBe(
      "Run TypeScript tests example.test.ts",
    );
    expect(
      preview(
        "ssh -F config -L 3000:localhost:3000 -L 4000:localhost:4000 host -N",
      ),
    ).toBe("Open 2 tunnels to host");
    expect(preview("git restore packages/ui/src/App.svelte")).toBe(
      "Restore App.svelte",
    );
    expect(preview('git grep -n "needle" src test')).toBe(
      'Search git files for "needle" in src, test',
    );
    expect(preview("docker compose -f compose.yml config")).toBe(
      "Validate Docker Compose config compose.yml",
    );
    expect(preview("cargo install wasm-pack --locked")).toBe(
      "Install Cargo package wasm-pack",
    );
  });

  it("summarizes file discovery and repository setup commands from real sessions", () => {
    const block = (cmd: string) => ({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd },
    });

    const commands = [
      "rg --files -g AGENTS.md -g '*toolbox*' -g pyproject.toml -g package.json",
      "ls -d /Users/jordan/git/toolbox /Users/jordan/git/AGENTS.md /Users/jordan/AGENTS.md 2>/dev/null",
      "git clone --recursive https://github.com/ExampleUser/toolbox.git /Users/jordan/git/toolbox",
    ];

    expect(visualToolPreviewText(block(commands[0]!))).toBe(
      "Find AGENTS.md, *toolbox*, pyproject.toml, package.json in .",
    );
    expect(visualToolPreviewText(block(commands[1]!))).toBe(
      "Read toolbox, git/AGENTS.md, jordan/AGENTS.md",
    );
    expect(visualToolPreviewText(block(commands[2]!))).toBe(
      "Clone github.com/ExampleUser/toolbox.git to toolbox",
    );
    for (const command of commands) {
      expect(visualToolCommandNicifierCoverage(block(command))).toMatchObject({
        fullyNicified: true,
        unnicifiedParts: [],
      });
    }
  });

  it("does not mistake rg file-search option values for the search root", () => {
    const block = (cmd: string) => ({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd },
    });

    expect(
      visualToolPreviewText(
        block(
          "/bin/zsh -lc \"rg --files --max-depth 1 /Users/jordan/Downloads -g '*fastvid*' -g '*.jsonl'\"",
        ),
      ),
    ).toBe("Find *fastvid*, *.jsonl in Downloads");
    expect(
      visualToolPreviewText(
        block(
          "rg --files --max-depth=1 /Users/jordan/Downloads -g '*.jsonl'",
        ),
      ),
    ).toBe("Find *.jsonl in Downloads");
  });

  it("does not present option values as positional command targets", () => {
    const preview = (cmd: string) =>
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd },
      });
    const cases: Array<[command: string, expected: string]> = [
      ["rg --files --max-filesize 10M /tmp -g '*.ts'", "Find *.ts in tmp"],
      ["rg --max-count 2 needle src", 'Search src for "needle"'],
      ["rg --color always needle src", 'Search src for "needle"'],
      ["grep -r needle src", 'Search src for "needle"'],
      ["grep --color needle src", 'Search src for "needle"'],
      ["git grep --max-count 2 needle src", 'Search git files for "needle" in src'],
      ["git ls-files --exclude '*.gen.ts' src", "List tracked files in src"],
      ["git diff --unified 3 -- src/a.ts", "Review diff a.ts"],
      ["git show --format full abc123", "Show abc123"],
      ["git show --format '%H:%s' abc123", "Show abc123"],
      ["ls -l --block-size K /tmp/project", "Read project"],
      ["ls -l /tmp/project --block-size K", "Read project"],
      ["mkdir --mode 755 build", "Create folder build"],
      ["touch --date yesterday marker.txt", "Create file marker.txt"],
      ["cp --suffix .bak source.txt dest.txt", "Copy source.txt -> dest.txt"],
      ["cp --target-directory dest source.txt", "Copy source.txt -> dest"],
      ["mv --suffix .old source.txt dest.txt", "Move source.txt -> dest.txt"],
      ["tail --bytes 200 app.log", "Read logs app.log"],
      ["tail --pid 123 -f app.log", "Read logs app.log"],
      ["npm install --prefix /tmp/app lodash", "Install npm package lodash"],
      ["npm view --registry https://registry.example pkg version", "Inspect npm package pkg"],
      ["npm --prefix /tmp/app install lodash", "Install npm package lodash"],
      ["cargo --color always test --jobs 4 crate_name", "Run Cargo test crate_name"],
      ["npx playwright test --workers 4 test/a.spec.ts", "Run Playwright tests a.spec.ts"],
      ["python -m pytest --maxfail 1 tests/test_a.py", "Run Pytest tests test_a.py"],
      ["docker --context remote ps", "Run Docker ps"],
      ["docker ps --format table", "Check containers"],
      ["docker logs --tail 100 app", "Run Docker logs app"],
      ["docker compose up --timeout 30 web", "Run Docker Compose up web"],
      [
        "docker run --name demo --env NODE_ENV=production alpine echo ok",
        "Run Docker run alpine echo ok",
      ],
      ["pgrep -u root node", 'Check processes for "node"'],
      ["ps aux | rg --max-count 2 node", 'Check processes for "node"'],
      ["docker ps | rg --max-count 2 api", 'Check containers for "api"'],
      ["git rev-list --count --max-count 3 main", "Count commits main"],
      [
        "ls -l --block-size K . && sed -n '1,20p' README.md",
        "Read README.md:1-20",
      ],
    ];

    for (const [command, expected] of cases) {
      expect(preview(command)).toBe(expected);
    }
  });

  it("summarizes Windows environment setup commands from nested SSH sessions", () => {
    const block = (cmd: string) => ({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd },
    });
    const preview = (cmd: string) => visualToolPreviewText(block(cmd));

    expect(
      preview(
        "Get-Command python,conda,docker,nvcc -ErrorAction SilentlyContinue | Select-Object Name,Source | ConvertTo-Json",
      ),
    ).toBe("Find commands python, conda, docker, nvcc");
    expect(preview("wsl --list --quiet")).toBe("List WSL distributions");
    expect(
      preview(
        "wsl --install -d Ubuntu-22.04 --no-launch --location E:\\ToolBox\\Ubuntu",
      ),
    ).toBe("Install WSL distribution Ubuntu-22.04 to Ubuntu");
    expect(
      preview(
        "curl.exe -fL https://cdimage.ubuntu.com/ubuntu-base/releases/22.04/release/ubuntu-base-22.04.5-base-amd64.tar.gz -o E:\\ToolBox\\ubuntu-base.tar.gz",
      ),
    ).toBe(
      "Fetch cdimage.ubuntu.com/ubuntu-base/releases/22.04/release/ubuntu-base-22.04.5-base-amd64.tar.gz to ubuntu-base.tar.gz",
    );
    expect(
      preview(
        "if ($LASTEXITCODE -eq 0) { wsl --import ToolBox E:\\ToolBox\\Ubuntu E:\\ToolBox\\ubuntu-base.tar.gz --version 2 }",
      ),
    ).toBe(
      "Import WSL distribution ToolBox to Ubuntu from ubuntu-base.tar.gz",
    );
    expect(
      visualToolCommandNicifierCoverage(
        block(
          "ssh build-win 'powershell.exe -NoProfile -Command \"Get-Command git -ErrorAction SilentlyContinue | Select-Object Source | ConvertTo-Json; wsl --list --quiet\"'",
        ),
      ),
    ).toMatchObject({ fullyNicified: true, unnicifiedParts: [] });
  });

  it("reports recursive nicifier completeness for chains and nested launchers", () => {
    const coverage = (cmd: string) =>
      visualToolCommandNicifierCoverage({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd },
      });

    expect(coverage("git status --short && frobnicate --all")).toMatchObject({
      kinds: ["git"],
      fullyNicified: false,
      unnicifiedParts: ["frobnicate --all"],
    });
    expect(
      coverage(
        `ssh host 'docker exec app sh -lc "npm view pkg version && cargo check"'`,
      ),
    ).toMatchObject({
      kinds: ["package", "cargo"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["npm", "cargo", "ssh", "docker"],
    });
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: `ssh host 'docker exec app sh -lc "npm view pkg version && cargo check"'`,
        },
      }),
    ).toBe("Inspect npm package pkg · Run Cargo check");
    expect(
      coverage(
        "/opt/homebrew/bin/node - <<'NODE'\nconst value = 1;\nconsole.log(value);\nNODE",
      ),
    ).toMatchObject({
      kinds: ["inline-script"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["node"],
    });
    expect(
      visualToolInlineScript({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "/opt/homebrew/bin/node - <<'NODE'\nconst value = 1;\nconsole.log(value);\nNODE",
        },
      }),
    ).toMatchObject({
      language: "js",
      code: "const value = 1;\nconsole.log(value);",
    });
    expect(
      coverage(
        "cat > /tmp/probe.js <<'EOF'\nconst npm = 'body text';\nEOF\nnpx playwright test probe.spec.ts",
      ),
    ).toMatchObject({
      kinds: ["filesystem", "test"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["npx"],
    });
    expect(
      coverage("git log --oneline -3 && printf '\\n---\\n' && git status"),
    ).toMatchObject({
      kinds: ["git", "git"],
      fullyNicified: true,
      unnicifiedParts: [],
    });
    expect(
      coverage("(cd packages/remotion && npx remotion still --help)"),
    ).toMatchObject({
      kinds: ["package"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["npx"],
    });
    expect(
      coverage(
        "ssh host 'sudo docker compose -f compose.yml config && git submodule status'",
      ),
    ).toMatchObject({
      kinds: ["docker", "git"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["docker", "git", "ssh"],
    });
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "ssh host 'sudo docker compose -f compose.yml config && git submodule status'",
        },
      }),
    ).toBe(
      "Validate Docker Compose config compose.yml · Inspect git submodules status",
    );
    expect(
      coverage(
        `npm view pkg version && node -p "require('./package.json').version" && python3 -c "print('ok')"`,
      ),
    ).toMatchObject({
      kinds: ["package", "runtime", "runtime"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["npm", "node", "python"],
    });
    expect(coverage("ssh host frobnicate --all")).toMatchObject({
      kinds: [],
      fullyNicified: false,
      unnicifiedParts: ["frobnicate --all"],
      families: ["ssh"],
    });
    expect(
      coverage(
        `ssh host 'sudo docker exec app sh -lc "curl -sf http://localhost/health"'`,
      ),
    ).toMatchObject({
      kinds: ["fetch"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["ssh", "docker"],
    });
    expect(coverage("source ~/.zshrc; npm -v")).toMatchObject({
      kinds: ["package"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["npm"],
    });
    expect(
      coverage("node --check src/index.js && python3.11 -c \"print('ok')\""),
    ).toMatchObject({
      kinds: ["runtime", "runtime"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["node", "python"],
    });
    expect(
      coverage(
        "node --test --test-concurrency=4 test/a.test.js && node --input-type=module -e \"console.log('ok')\" && git ls-remote --heads origin",
      ),
    ).toMatchObject({
      kinds: ["test", "runtime", "git"],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["node", "git"],
    });
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "node --test --test-concurrency=4 test/a.test.js && node --input-type=module -e \"console.log('ok')\" && git ls-remote --heads origin",
        },
      }),
    ).toBe(
      "Run Node tests a.test.js · Evaluate Node expression · Inspect remote git refs origin",
    );
  });

  it("unwraps unset-only env commands and preserves their environment operations", () => {
    for (const prefix of ["env -u PYTHONPATH", "env --unset PYTHONPATH", "env --unset=PYTHONPATH", "/usr/bin/env -u PYTHONPATH --"]) {
      expect(nicifyCommand(`${prefix} rg --files src`)).toMatchObject({
        text: "Read directory src",
        fullyNicified: true,
        env: [{ name: "PYTHONPATH", value: "", unset: true }],
      });
    }
    expect(nicifyCommand("env -i rg --files src").text).toBe("Read directory src");
    expect(nicifyCommand("env -u PYTHONPATH zsh -lc 'git status --short'").text).toBe("Check git status");
    const block = { type: "tool_use" as const, toolName: "exec_command", toolInput: { cmd: "env -u PYTHONPATH PORT=5199 rg --files src" } };
    expect(visualToolEnvTooltipText(block)).toBe("unset PYTHONPATH\nPORT=5199");
    const quoted = `env -u PYTHONPATH rg 'hello world' 'src folder'`;
    expect(nicifyCommand(quoted).summaries).toEqual(nicifyCommand(`rg 'hello world' 'src folder'`).summaries);
    const nested = `env -u PYTHONPATH zsh -lc "env -u DYLD_LIBRARY_PATH rg --files src"`;
    expect(nicifyCommand(nested)).toMatchObject({ text: "Read directory src", fullyNicified: true,
      env: [{ name: "PYTHONPATH", value: "", unset: true }, { name: "DYLD_LIBRARY_PATH", value: "", unset: true }] });
  });

  it("handles adjacent env wrapper forms without inventing executable payloads", () => {
    for (const prefix of ["env", "/usr/bin/env --", "env -uPYTHONPATH", "env -i -uPYTHONPATH"]) {
      expect(nicifyCommand(`${prefix} rg --files src`)).toMatchObject({ text: "Read directory src", fullyNicified: true });
    }
    for (const command of ["env", "env FOO=bar", "env -u PYTHONPATH", "env --unknown bash -lc 'git status --short'"]) {
      expect(nicifyCommand(command)).toMatchObject({ fullyNicified: false, unnicifiedParts: [command] });
    }
  });

  it("shows nested environment operations in one tooltip and displays the Python script", () => {
    const command = [
      'native="$HOME/local"',
      'fixture="$PWD/scene.usda"',
      'env -u PXR_PLUGINPATH_NAME PYTHONPATH="$native/lib/python" TF_DEBUG=PLUG_LOAD /usr/local/bin/python3 "$native/bin/usdrecord" --frames 1,24 "$fixture" > storm.log 2>&1',
    ].join("\n");
    const block = {
      type: "tool_use" as const,
      toolName: "exec_command",
      toolInput: { cmd: `/bin/zsh -lc '${command}'` },
    };
    expect(visualToolEnvTooltipText(block)).toBe(
      [
        "native=$HOME/local",
        "fixture=$PWD/scene.usda",
        "unset PXR_PLUGINPATH_NAME",
        "PYTHONPATH=$native/lib/python",
        "TF_DEBUG=PLUG_LOAD",
      ].join("\n"),
    );
    expect(visualToolPreviewText(block)).toBe(
      "Run Python script $native/bin/usdrecord --frames 1,24 $fixture",
    );
    expect(visualToolExecutionLayers(block)).toEqual([
      { kind: "shell", label: "Zsh" },
      { kind: "runtime", label: "Python" },
    ]);
  });

  it("unwraps consecutive env wrappers even for an unknown executable", () => {
    const block = {
      type: "tool_use" as const,
      toolName: "exec_command",
      toolInput: { cmd: "env -u OUTER env -u INNER CUSTOM=1 unknown-tool arg" },
    };
    expect(visualToolEnvTooltipText(block)).toBe(
      "unset OUTER\nunset INNER\nCUSTOM=1",
    );
    expect(visualToolPreviewText(block)).toBe("unknown-tool arg");
  });

  it("uses the first Python file argument as the script even without a suffix", () => {
    expect(
      nicifyCommand("python3 -X utf8 bin/render --asset scene.py").summaries,
    ).toEqual([
      {
        kind: "script-file",
        language: "Python",
        script: "bin/render",
        args: ["--asset", "scene.py"],
      },
    ]);
    expect(nicifyCommand("python3 - < input.py").summaries).toEqual([]);
    expect(
      nicifyCommand("git status && python3 -m compileall src").kinds,
    ).toEqual(["git", "runtime"]);
    expect(nicifyCommand("python3 bin/render --help").summaries).toEqual([
      {
        kind: "script-file",
        language: "Python",
        script: "bin/render",
        args: ["--help"],
      },
    ]);
  });

  it("keeps pipeline stages out of search targets in a command chain", () => {
    const search = "rg -n 'Renderer plugin|error' logs/storm.log | tail -30";
    const command = nicifyCommand(`${search}\ngit status --short`);
    expect(command.summaries[0]).toEqual(nicifyCommand(search).summaries[0]);
    expect(command.text).toBe(
      'Search storm.log for "Renderer plugin|error" · Check git status',
    );
    expect(
      command.parts
        .filter((part) => part.kind === "path")
        .map((part) => part.path),
    ).toEqual(["logs/storm.log"]);
  });

  it("makes bounded file reads readable through tight pipelines", () => {
    const cases = [
      ["head -185 src/App.svelte", "Read App.svelte:1-185"],
      ["head -c 700 src/app.js", "Read app.js first 700 bytes"],
      ["cat 'src/my file.ts'|head -85", "Read my file.ts:1-85"],
      ["cat target/build.log|tail -45", "Read logs build.log last 45"],
      ["tail -40 target/test.log|cut -c1-200", "Read logs test.log last 40 · first 200 columns"],
    ];
    for (const [command, label] of cases) {
      expect(nicifyCommand(command!).text).toBe(label!);
      expect(nicifyCommand(command!).fullyNicified).toBe(true);
    }
    expect(nicifyCommand("head -n -3 src/app.js").fullyNicified).toBe(false);
    expect(nicifyCommand("cat a.ts b.ts|head -3").fullyNicified).toBe(false);
  });

  it("keeps standalone environment commands separate at shell boundaries", () => {
    for (const command of [
      "env\nrg --files src",
      "env -u NAME; rg --files src",
    ]) {
      expect(nicifyCommand(command)).toMatchObject({
        text: expect.stringMatching(/^env.* · Read directory src$/),
        env: [],
      });
    }
    for (const command of ["env -u NAME | tail -5", "env -u NAME 2> env.log"]) {
      expect(nicifyCommand(command)).toMatchObject({
        env: [],
        unnicifiedParts: [command],
      });
    }
    expect(
      nicifyCommand(["env -u NAME \\", "  rg --files src"].join("\n")),
    ).toMatchObject({
      text: "Read directory src",
      env: [{ name: "NAME", value: "", unset: true }],
    });
  });

  it("uses the Python invocation mode before interpreting its arguments", () => {
    const script = {
      type: "tool_use" as const,
      toolName: "exec_command",
      toolInput: { cmd: "python3 bin/render -c config.yml --help" },
    };
    expect(visualToolInlineScript(script)).toBeUndefined();
    expect(visualToolPreviewText(script)).toBe(
      "Run Python script render -c config.yml --help",
    );
    expect(nicifyCommand("python3 -Im render --help").summaries).toEqual([
      {
        kind: "runtime",
        runtime: "Python",
        action: "module",
        targets: ["render"],
      },
    ]);
    expect(
      nicifyCommand("python3 -Im pytest tests/test_render.py").kinds,
    ).toEqual(["test"]);
    expect(nicifyCommand("python3.12 -Ic'print(42)'").inlineScript).toMatchObject(
      {
        language: "python",
        code: "print(42)",
      },
    );
    expect(nicifyCommand("python3 -V").text).toBe("Check Python version");
    expect(nicifyCommand("python3 -v").text).toBe("");
    expect(nicifyCommand("python3 - --help").summaries).toEqual([]);
    expect(
      nicifyCommand("printf '%s' python3 -Ic'print(42)'").inlineScript,
    ).toBeUndefined();
    expect(
      visualToolInlineScript({
        ...script,
        toolInput: { cmd: "git status && python3 -c 'print(42)'" },
      }),
    ).toMatchObject({ language: "python", code: "print(42)" });
  });

  it("keeps file listing, fallback searches and redirections distinct", () => {
    for (const command of [
      "rg --files src | head -5",
      "git status && rg --files src | head -5",
    ]) {
      expect(nicifyCommand(command).summaries.at(-1)).toEqual({
        kind: "find",
        root: "src",
        patterns: [],
      });
    }
    expect(nicifyCommand("rg -n key a.txt || rg -n key b.txt").summaries).toEqual(
      [
        { kind: "search", pattern: "key", paths: ["a.txt"] },
        { kind: "search", pattern: "key", paths: ["b.txt"] },
      ],
    );
    expect(nicifyCommand("rg 'a|b' source.log > result.log").summaries).toEqual([
      { kind: "search", pattern: "a|b", paths: ["source.log"] },
    ]);
    expect(
      nicifyCommand(
        "rg key $(printf a || printf b) | tail -3 || rg key fallback.log",
      ).summaries,
    ).toEqual([
      { kind: "search", pattern: "key", paths: ["$(printf a || printf b)"] },
      { kind: "search", pattern: "key", paths: ["fallback.log"] },
    ]);
  });

  it("does not interpret shell positional arguments as additional commands", () => {
    expect(nicifyCommand(`zsh -lc 'git status --short' 'name && git diff --stat'`)).toMatchObject({
      text: "Check git status", summaries: [{ kind: "git" }], fullyNicified: true,
    });
    for (const prefix of ["sudo -u root", "wsl -d Ubuntu --"]) {
      expect(nicifyCommand(`${prefix} sh -c 'git status --short' 'name && git diff --stat'`).text).toBe("Check git status");
      expect(nicifyCommand(`${prefix} rg 'hello world' 'src folder'`).summaries).toEqual(nicifyCommand(`rg 'hello world' 'src folder'`).summaries);
    }
  });

  it("exposes command nicification without a transcript message wrapper", () => {
    expect(
      nicifyCommand(
        `ssh host 'docker exec app sh -lc "npm view pkg version && cargo check"'`,
      ),
    ).toMatchObject({
      text: "Inspect npm package pkg · Run Cargo check",
      summaries: [{ kind: "package" }, { kind: "cargo" }],
      fullyNicified: true,
      unnicifiedParts: [],
      families: ["npm", "cargo", "ssh", "docker"],
    });

    expect(nicifyCommand("git status --short && frobnicate --all")).toMatchObject(
      {
        text: "Check git status · frobnicate --all",
        summaries: [{ kind: "git" }],
        fullyNicified: false,
        unnicifiedParts: ["frobnicate --all"],
        families: ["git"],
      },
    );
  });

  it("reuses an immutable tool preview across transcript rerenders", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "git status --short" },
    };
    const scriptBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "python3 -c 'print(1)'" },
    };

    expect(visualToolPreviewParts(block)).toBe(visualToolPreviewParts(block));
    expect(visualToolMediaBlocks(block)).toBe(visualToolMediaBlocks(block));
    expect(visualToolInlineScript(scriptBlock)).toBe(
      visualToolInlineScript(scriptBlock),
    );

    let commandReads = 0;
    const remoteBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        get cmd() {
          commandReads += 1;
          return "ssh build-host git status --short";
        },
      },
    };
    expect(visualToolRemoteHostLabel(remoteBlock)).toBe("build-host");
    expect(visualToolRemoteHostLabel(remoteBlock)).toBe("build-host");
    expect(commandReads).toBe(1);
  });

  it("summarizes sed file reads while preserving the raw command payload", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/bin/zsh -lc \"sed -n '60,155p' usd-wasm/src/create.three.js\"",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Read create.three.js:60-155");
    expect(visualToolPreviewParts(block)).toEqual([
      { kind: "text", text: "Read " },
      {
        kind: "path",
        text: "create.three.js:60-155",
        path: "usd-wasm/src/create.three.js",
        range: ":60-155",
      },
    ]);
    expect(visualToolCallPayloadText(block)).toContain(
      "/bin/zsh -lc \\\"sed -n '60,155p' usd-wasm/src/create.three.js\\\"",
    );
  });

  it("formats reusable path preview targets with parent and ambiguity context", () => {
    expect(
      visualPathPreviewTargets([
        "src/routes/a/+page.svelte:1-20",
        "src/routes/b/+page.svelte",
        "/repo/skills/imagegen/SKILL.md",
      ]),
    ).toEqual([
      {
        kind: "path",
        text: "a/+page.svelte:1-20",
        path: "src/routes/a/+page.svelte",
        range: ":1-20",
      },
      {
        kind: "path",
        text: "b/+page.svelte",
        path: "src/routes/b/+page.svelte",
        range: "",
      },
      {
        kind: "path",
        text: "imagegen/SKILL.md",
        path: "/repo/skills/imagegen/SKILL.md",
        range: "",
      },
    ]);
  });

  it("normalizes Unix shell launch wrappers before previewing commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/usr/bin/env bash -lc 'git diff --stat'",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Review diff stats");
    expect(visualToolLauncherLabel(block)).toBe("bash");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput:
          'exec_command {"cmd":"/bin/zsh -lc \'git status --short\'","workdir":"/repo"}',
      }),
    ).toBe("Check git status");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput:
          'exec_command {"cmd":"/bin/zsh -lc \'git diff --check\'","workdir":"/repo"}',
      }),
    ).toBe("Check diff whitespace");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput:
          'exec_command {"cmd":"/bin/zsh -lc \'git diff --stat\'","workdir":"/repo"}',
      }),
    ).toBe("Review diff stats");
  });

  it("summarizes common git commands around the intent and paths", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git status --short" },
      }),
    ).toBe("Check git status");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "git diff -- packages/ui/src/SessionView.svelte packages/ui/src/codex-event-stream.ts",
        },
      }),
    ).toBe("Review diff SessionView.svelte, codex-event-stream.ts");

    expect(
      visualToolPreviewParts({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "git diff -- packages/ui/src/SessionView.svelte packages/ui/src/codex-event-stream.ts",
        },
      }),
    ).toEqual([
      { kind: "text", text: "Review diff " },
      {
        kind: "path",
        text: "SessionView.svelte",
        path: "packages/ui/src/SessionView.svelte",
        range: "",
        diffKind: "workdir",
      },
      { kind: "text", text: ", " },
      {
        kind: "path",
        text: "codex-event-stream.ts",
        path: "packages/ui/src/codex-event-stream.ts",
        range: "",
        diffKind: "workdir",
      },
    ]);

    expect(
      visualToolPreviewParts({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "git diff --cached -- packages/ui/src/SessionView.svelte",
        },
      }),
    ).toEqual([
      { kind: "text", text: "Review staged diff " },
      {
        kind: "path",
        text: "SessionView.svelte",
        path: "packages/ui/src/SessionView.svelte",
        range: "",
        diffKind: "staged",
      },
    ]);

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git diff --cached --stat" },
      }),
    ).toBe("Review staged diff stats");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git diff --check" },
      }),
    ).toBe("Check diff whitespace");
    expect(
      visualToolIconNameForPreview({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git -C /Users/jordan/git/OpenUSD diff --check" },
      }),
    ).toBe("git");

    const stageBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "git add -- domain.ts i18n.ts store.ts routes/+page.server.ts routes/+page.svelte",
      },
    };
    expect(visualToolPreviewText(stageBlock)).toBe(
      "Stage domain.ts, i18n.ts, store.ts, routes/+page.server.ts, routes/+page.svelte",
    );
    expect(visualToolCommandResultBadges(stageBlock)).toEqual([
      {
        label: "5 files",
        tone: "neutral",
        title: "5 files staged",
      },
    ]);

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git rev-list --count needle/main..HEAD" },
      }),
    ).toBe("Count commits needle/main..HEAD");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "git rev-list --count needle/main..HEAD && git diff --check",
        },
      }),
    ).toBe("Count commits needle/main..HEAD · Check diff whitespace");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git remote -v" },
      }),
    ).toBe("Check git remotes");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: 'git status --short && git remote -v && rg -n "\\|" head',
        },
      }),
    ).toBe('Check git status · Check git remotes · Search head for "|"');

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "git check-ignore -v full_assets/Kitchen_set full_assets/Kitchen_set_draco/Kitchen_set_draco.usda || true",
        },
      }),
    ).toBe("Check git ignore for Kitchen_set, Kitchen_set_draco.usda");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: 'git show HEAD:packages/ui/src/SessionView.svelte | rg -n "codexAppHistoryKey"',
        },
      }),
    ).toBe('Search SessionView.svelte from HEAD for "codexAppHistoryKey"');

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git ls-files tests/fixtures | head -80" },
      }),
    ).toBe("List tracked files in tests/fixtures");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "git log --oneline -5" },
      }),
    ).toBe("Show recent commits");
  });

  it("summarizes common test and check commands", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "bun test packages/ui/test/codex-event-stream.test.ts --grep loads",
        },
      }),
    ).toBe("Run Bun tests codex-event-stream.test.ts");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx vitest run src/lib/audioMix.test.js src/lib/timelineTracks.test.js",
        },
      }),
    ).toBe("Run Vitest tests audioMix.test.js, timelineTracks.test.js");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "uv run --project local-models/server --group dev pytest local-models/server/tests/test_app.py",
        },
      }),
    ).toBe("Run Pytest tests test_app.py");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx playwright test tests/e2e/app.spec.js --project=chromium",
        },
      }),
    ).toBe("Run Playwright tests app.spec.js");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "npx tsc --noEmit" },
      }),
    ).toBe("Run TypeScript check");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "npx svelte-check --fail-on-warnings=false" },
      }),
    ).toBe("Run Svelte check");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "bash -n scripts/setup_optional_models.sh scripts/moebius/inpaint.sh",
        },
      }),
    ).toBe("Check shell syntax setup_optional_models.sh, inpaint.sh");
  });

  it("shows test result badges from paired command output", () => {
    const bun = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "bun test packages/ui/test/last-user-message.test.ts" },
    };
    expect(
      visualToolTestResultBadges(bun, {
        type: "tool_result",
        text: "Chunk ID: b1\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 10\nOutput:\n(pass) one\n(pass) two\n(skip) later\n1 todo\n\n 2 pass\n 0 fail\n 1 skip\n 1 todo",
      }),
    ).toEqual([
      { label: "✓2", tone: "success", title: "2 tests passed\n- one\n- two" },
      { label: "skip 1", tone: "neutral", title: "1 test skipped\n- later" },
      { label: "todo 1", tone: "neutral", title: "1 todo test" },
    ]);

    expect(
      visualToolTestResultBadges(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "npx vitest run src/lib/audioMix.test.js" },
        },
        {
          type: "tool_result",
          text: "Chunk ID: v1\nWall time: 0.1000 seconds\nProcess exited with code 1\nOriginal token count: 10\nOutput:\nTest Files  1 failed | 2 passed (3)\nTests  3 failed | 20 passed (23)\nWarnings  2",
        },
      ),
    ).toEqual([
      { label: "✕3", tone: "danger", title: "3 tests failed" },
      { label: "⚠2", tone: "warning", title: "2 warnings" },
      { label: "✓20", tone: "success", title: "20 tests passed" },
    ]);

    expect(
      visualToolTestResultBadges(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: {
            cmd: "npx playwright test tests/e2e/api-and-pipeline.spec.js --project=chromium",
          },
        },
        {
          type: "tool_result",
          text: "Exit code: 1\nWall time: 34.0000 seconds\nOutput:\nRunning 3 tests using 1 worker\n  ✘  1 tests/e2e/api-and-pipeline.spec.js:12:1 › subtitle blocks in Cut mode (30.0s)\n  ✓  2 tests/e2e/api-and-pipeline.spec.js:34:1 › opens timeline (1.0s)\n  ✓  3 tests/e2e/api-and-pipeline.spec.js:52:1 › exports captions (1.2s)",
        },
      ),
    ).toEqual([
      {
        label: "✕1",
        tone: "danger",
        title:
          "1 test failed\n- tests/e2e/api-and-pipeline.spec.js:12:1 › subtitle blocks in Cut mode",
      },
      {
        label: "✓2",
        tone: "success",
        title:
          "2 tests passed\n- tests/e2e/api-and-pipeline.spec.js:34:1 › opens timeline\n- tests/e2e/api-and-pipeline.spec.js:52:1 › exports captions",
      },
    ]);

    expect(
      visualToolTestResultBadges(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: {
            cmd: "FORCE_COLOR=0 npx playwright test e2e/graph-editor-authoring.spec.ts e2e/graph-editor.spec.ts --reporter=dot",
          },
        },
        {
          type: "tool_result",
          text: 'Script completed\nWall time 0.0 seconds\nOutput:\n\n{"chunk_id":"986178","wall_time_seconds":0.000002542,"exit_code":1,"original_token_count":302,"output":"·······\\n\\n  1) e2e/graph-editor-authoring.spec.ts:297:5 › Graph editor authoring UX › Rhino subgraph edits can be reapplied without invalid multioutput handles \\n\\n    Error: expected locator to be visible\\n\\n  1 failed\\n    e2e/graph-editor-authoring.spec.ts:297:5 › Graph editor authoring UX › Rhino subgraph edits can be reapplied without invalid multioutput handles \\n  48 passed (3.6m)\\n"}',
        },
      ),
    ).toEqual([
      {
        label: "✕1",
        tone: "danger",
        title: "1 test failed",
      },
      { label: "✓48", tone: "success", title: "48 tests passed" },
    ]);

    expect(
      visualToolTestResultBadges(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: "pytest local-models/server/tests/test_app.py" },
        },
        {
          type: "tool_result",
          text: "Chunk ID: p1\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 10\nOutput:\n================ 7 passed, 2 warnings in 1.20s ================",
        },
      ),
    ).toEqual([
      { label: "⚠2", tone: "warning", title: "2 warnings" },
      { label: "✓7", tone: "success", title: "7 tests passed" },
    ]);

    const svelte = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "npx svelte-check --fail-on-warnings=false" },
    };
    expect(
      visualToolTestResultBadges(svelte, {
        type: "tool_result",
        text: "Chunk ID: s1\nWall time: 13.0000 seconds\nProcess exited with code 0\nOriginal token count: 10\nOutput:\nLoading svelte-check in workspace: /repo\nGetting Svelte diagnostics...\nsvelte-check found 0 errors and 13 warnings in 8 files",
      }),
    ).toEqual([{ label: "⚠13", tone: "warning", title: "13 Svelte warnings" }]);
    expect(
      visualToolTestResultBadges(svelte, {
        type: "tool_result",
        text: "Chunk ID: s2\nWall time: 13.0000 seconds\nProcess exited with code 0\nOriginal token count: 10\nOutput:\nsvelte-check found 0 errors and 0 warnings",
      }),
    ).toEqual([
      { label: "✓", tone: "success", title: "No Svelte diagnostics" },
    ]);
  });

  it("summarizes process cleanup commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/bin/zsh -lc 'kill 60465 60466 60467 60475 || true'",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Stop processes 60465, 60466, 60467, 60475",
    );
    expect(visualToolCallPayloadText(block)).toContain(
      "kill 60465 60466 60467 60475",
    );
  });

  it("summarizes process inspection commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ps -axo pid,ppid,stat,etime,%cpu,%mem,command | rg 'run-three-matrix|playwright test --'",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      'Check processes for "run-three-matrix|playwright test --"',
    );
    expect(visualToolCallPayloadText(block)).toContain("ps -axo");
  });

  it("summarizes pgrep process inspection commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "pgrep -af 'ssh -N -L 45600:127.0.0.1:45600 build-win' || true",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      'Check processes for "ssh -N -L 45600:127.0.0.1:45600 build-win"',
    );
    expect(visualToolIconNameForPreview(block)).toBe("process_check");
    expect(visualToolCallPayloadText(block)).toContain("pgrep -af");
  });

  it("summarizes lsof port checks without hiding the raw command", () => {
    const processOnPort = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "lsof -ti tcp:5173 | xargs -r ps -o pid=,command= -p",
      },
    };
    const listeningPort = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "lsof -nP -iTCP:5254 -sTCP:LISTEN || true",
      },
    };
    const listenerScan = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "lsof -iTCP -sTCP:LISTEN -n -P | rg ':3001|:5173|:4173'",
      },
    };

    expect(visualToolPreviewText(processOnPort)).toBe("Check port 5173");
    expect(visualToolPreviewText(listeningPort)).toBe("Check port 5254");
    expect(visualToolPreviewText(listenerScan)).toBe(
      "Check ports 3001, 5173, 4173",
    );
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: 'lsof -nP -iTCP -sTCP:LISTEN | rg "5173|vite|node"',
        },
      }),
    ).toBe("Check listeners for 5173, vite, node");
    expect(visualToolCallPayloadText(processOnPort)).toContain(
      "lsof -ti tcp:5173",
    );
  });

  it("summarizes listener and log chains without setup sleeps", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sleep 3; lsof -nP -iTCP:55173 -sTCP:LISTEN || true; tail -n 50 logs/cursor-labeler-vite-55173.log",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Wait for 3s · Check port 55173 · Read logs cursor-labeler-vite-55173.log last 50",
    );
    expect(visualToolCallPayloadText(block)).toContain("sleep 3; lsof");
  });

  it("summarizes setup probes and port checks around the meaningful commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "command -v agent-browser || npx agent-browser --version; lsof -ti tcp:3000; lsof -ti tcp:5173",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Check port 3000 · Check port 5173",
    );
    expect(visualToolIconNameForPreview(block)).toBe("port_check");
    expect(visualToolCallPayloadText(block)).toContain(
      "command -v agent-browser",
    );
  });

  it("summarizes web.run calls wrapped in custom exec scripts", () => {
    const block = {
      type: "tool_use",
      toolName: "exec",
      toolInput:
        'const res = await tools.web__run({search_query:[{"q":"site:spec.c2pa.org specifications 2.4 C2PA Specification"},{"q":"site:mediabunny.dev guide metadata tags Input getMetadataTags Output setMetadataTags"}],"response_length":"medium"}); text(JSON.stringify(res).slice(0,20000));',
    };

    expect(visualToolPreviewText(block)).toBe(
      "Search web for site:spec.c2pa.org specifications 2.4 C2PA Specification, site:mediabunny.dev guide metadata tags Input getMetadataTags Output setMetadataTags",
    );
    expect(visualToolIconNameForPreview(block)).toBe("fetch");
    expect(visualToolCallPayloadText(block)).toContain("tools.web__run");
  });

  it("summarizes web.run find calls with unquoted object keys", () => {
    const block = {
      type: "tool_use",
      toolName: "exec",
      toolInput:
        'const r = await tools.web__run({find:[{ref_id:"turn3search0",pattern:"ChapterAtom"},{ref_id:"turn3search0",pattern:"ChapterTimeStart"},{ref_id:"turn3search0",pattern:"Attachments"}],response_length:"long"});text(r);',
    };

    expect(visualToolPreviewText(block)).toBe(
      "Find web text ChapterAtom, ChapterTimeStart, Attachments",
    );
    expect(visualToolIconNameForPreview(block)).toBe("fetch");
  });

  it("summarizes direct structured web.run tool calls", () => {
    const block = {
      type: "tool_use",
      toolName: "web.run",
      toolInput: {
        open: [
          { ref_id: "turn0search0" },
          { ref_id: "https://github.com/contentauth/c2pa-js" },
        ],
        response_length: "long",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Open web pages turn0search0, https://github.com/contentauth/c2pa-js",
    );
    expect(visualToolIconNameForPreview(block)).toBe("fetch");
  });

  it("summarizes tail log reads as log previews", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "tail -80 /tmp/usd-wg-assets-5173.log",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Read logs usd-wg-assets-5173.log last 80",
    );
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "usd-wg-assets-5173.log",
      path: "/tmp/usd-wg-assets-5173.log",
      range: "",
    });
  });

  it("uses the read icon for file read previews", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,220p' packages/ui/test/icons.test.ts",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Read icons.test.ts:1-220");
    expect(visualToolIconNameForPreview(block)).toBe("read");
  });

  it("summarizes screen session listings", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "screen -ls | sed -n '1,80p'",
      },
    };

    expect(visualToolPreviewText(block)).toBe("List screen sessions");
    expect(visualToolIconNameForPreview(block)).toBe("list");
    expect(visualToolCallPayloadText(block)).toContain("screen -ls");
  });

  it("summarizes workflow CLI commands", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "gh pr view 42 --json title,url,statusCheckRollup",
        },
      }),
    ).toBe("Inspect GitHub PR 42");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "gcloud run services list --platform managed --region europe-west1",
        },
      }),
    ).toBe("List Google Cloud Run services europe-west1");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "tailscale status --json",
        },
      }),
    ).toBe("Check Tailscale status");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "tmux list-sessions",
        },
      }),
    ).toBe("List tmux sessions");
  });

  it("summarizes system probe commands", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "df -h /Users/jordan/git",
        },
      }),
    ).toBe("Check disk space git");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "stat -f '%z %Sm' package.json",
        },
      }),
    ).toBe("Check file metadata package.json");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "file -b /tmp/render.png",
        },
      }),
    ).toBe("Identify file render.png");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "readlink -f node_modules/.bin/vite",
        },
      }),
    ).toBe("Resolve link vite");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "command -v agent-browser",
        },
      }),
    ).toBe("Find command agent-browser");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "shasum -a 256 dist/app.js",
        },
      }),
    ).toBe("Checksum app.js");
  });

  it("summarizes direct script file commands with language and arguments", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "node .codex/skills/session-understanding/scripts/scan-agent-sessions.mjs --days 1 --json",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Run JavaScript script scan-agent-sessions.mjs --days 1 --json",
    );
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "scan-agent-sessions.mjs",
      path: ".codex/skills/session-understanding/scripts/scan-agent-sessions.mjs",
      range: "",
    });

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "bash scripts/setup_optional_models.sh --dry-run",
        },
      }),
    ).toBe("Run Shell script setup_optional_models.sh --dry-run");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "python3 scripts/analyze_conversions.py --input assets.json",
        },
      }),
    ).toBe("Run Python script analyze_conversions.py --input assets.json");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "swift scripts/render.swift --preview",
        },
      }),
    ).toBe("Run Swift script render.swift --preview");
  });

  it("summarizes wc counts", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "wc -l packages/ui/src/SessionView.svelte packages/ui/src/VisualTranscript.svelte",
        },
      }),
    ).toBe("Count lines in SessionView.svelte, VisualTranscript.svelte");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "wc -c < bookmarklet.txt",
        },
      }),
    ).toBe("Count bytes in bookmarklet.txt");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "find submodules/glTF-Sample-Assets/Models -path '*/glTF-Binary/*.glb' | wc -l",
        },
      }),
    ).toBe("Count items in Models");
  });

  it("summarizes disk usage checks", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "du -sh full_assets/Kitchen_set full_assets/Kitchen_set_draco && du -ch full_assets/Kitchen_set/assets/**/*.geom.usd | tail -1",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Check size of Kitchen_set, Kitchen_set_draco, assets/**/*.geom.usd",
    );
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "Kitchen_set",
      path: "full_assets/Kitchen_set",
      range: "",
    });
  });

  it("summarizes jq JSON queries", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "jq '.scripts' package.json",
        },
      }),
    ).toBe("Query JSON package.json .scripts");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "cat package.json | jq '.scripts'",
        },
      }),
    ).toBe("Query JSON package.json .scripts");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "curl -fsS http://127.0.0.1:8765/api/health | jq '{status, config}'",
        },
      }),
    ).toBe("Query JSON 127.0.0.1:8765/api/health {status, config}");
  });

  it("summarizes awk text processing without hiding raw commands", () => {
    const direct = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "awk -F, '{print $1}' data/results.csv",
      },
    };
    const pipedFile = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "cat packages/ui/package.json | awk '/svelte/ {print $1}'",
      },
    };
    const pipedFetch = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "curl -fsS http://127.0.0.1:8765/metrics | awk '/http_requests/ {print $2}'",
      },
    };

    expect(visualToolPreviewText(direct)).toBe(
      "Process text in results.csv with awk {print $1}",
    );
    expect(visualToolPreviewParts(direct)).toContainEqual({
      kind: "path",
      text: "results.csv",
      path: "data/results.csv",
      range: "",
    });
    expect(visualToolPreviewText(pipedFile)).toBe(
      "Process text in ui/package.json with awk /svelte/ {print $1}",
    );
    expect(visualToolPreviewText(pipedFetch)).toBe(
      "Process text from 127.0.0.1:8765/metrics with awk /http_requests/ {print $2}",
    );
    expect(visualToolCallPayloadText(direct)).toContain("awk -F,");
  });

  it("summarizes Windows filesystem cleanup and creation commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'powershell -NoProfile -Command "Remove-Item -Recurse -Force C:\\Users\\runner\\nextcloud-demo-test -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force C:\\Users\\runner\\nextcloud-demo-test"',
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Delete folder nextcloud-demo-test · Create folder nextcloud-demo-test",
    );
    expect(visualToolPreviewParts(block)).toEqual([
      { kind: "text", text: "Delete folder " },
      {
        kind: "path",
        text: "nextcloud-demo-test",
        path: "C:\\Users\\runner\\nextcloud-demo-test",
        range: "",
      },
      { kind: "text", text: " · " },
      { kind: "text", text: "Create folder " },
      {
        kind: "path",
        text: "nextcloud-demo-test",
        path: "C:\\Users\\runner\\nextcloud-demo-test",
        range: "",
      },
    ]);
    expect(visualToolCallPayloadText(block)).toContain("Remove-Item");
  });

  it("summarizes Unix filesystem cleanup and creation commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "rm -rf /tmp/supergit-test && mkdir -p /tmp/supergit-test && touch /tmp/supergit-test/ready.txt",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Delete folder supergit-test · Create folder supergit-test · Create file ready.txt",
    );
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "supergit-test",
      path: "/tmp/supergit-test",
      range: "",
    });
    expect(visualToolCommandResultBadges(block)).toEqual([
      {
        label: "3 paths",
        tone: "neutral",
        title: "3 paths touched",
      },
    ]);

    expect(
      visualToolCommandResultBadges({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "mkdir -p /tmp/one-folder" },
      }),
    ).toEqual([]);
  });

  it("ignores shell option setup when summarizing chained filesystem commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'set -euo pipefail; mkdir -p .git/info; exclude=.git/info/exclude; touch "$exclude"',
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Create folder info · Create file $exclude",
    );
    expect(visualToolCallPayloadText(block)).toContain("set -euo pipefail");
  });

  it("summarizes the work after a file creation mask and exported shell setup", () => {
    const cmd = `/bin/zsh -lc 'umask 077; export PATH="$HOME/bin:$PATH"; work="$HOME/work"; git status --short; sed -n "1,20p" AGENTS.md; rg -n "preview" src'`;
    const block = { type: "tool_use", toolName: "exec_command", toolInput: { cmd } } as const;
    expect(visualToolPreviewText(block)).toBe(
      'Check git status · Read AGENTS.md:1-20 · Search src for "preview"',
    );
    expect(visualToolIconNameForPreview(block)).toBe("git");
    expect(visualToolEnvSummaryLabel(block)).toBe("ENV");
    expect(visualToolEnvTooltipText(block)).toContain("PATH=");
    expect(visualToolCallPayloadText(block)).toContain("umask 077");
    expect(nicifyCommand(cmd)).toMatchObject({
      fullyNicified: true,
      unnicifiedParts: [],
    });
  });

  it("keeps a permission query or a permission change that is itself the work", () => {
    expect(nicifyCommand("umask -S; git status").text).toBe(
      "Check default file permissions · Check git status",
    );
    expect(nicifyCommand("set -e; umask 027").text).toBe(
      "Set default file permissions (umask 027)",
    );
    expect(nicifyCommand("git status; umask 027").text).toBe(
      "Check git status · Set default file permissions (umask 027)",
    );
    expect(nicifyCommand("umask 027; umask").text).toBe(
      "Set default file permissions (umask 027) · Check default file permissions",
    );
    expect(nicifyCommand("umask 089; git status").unnicifiedParts).toEqual(["umask 089"]);
  });

  it("keeps exported values available without empty segments in a command preview", () => {
    const cmd = "git status; export COUNT=2; sed -n '5,10p' src/App.svelte";
    expect(nicifyCommand(cmd)).toMatchObject({
      text: "Check git status · Read App.svelte:5-10",
      env: [{ name: "COUNT", value: "2" }],
      fullyNicified: true,
      unnicifiedParts: [],
    });
  });

  it("summarizes file copy and move commands with file-count badges", () => {
    const copyBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "cp src/App.svelte /tmp/App.svelte" },
    };
    expect(visualToolPreviewText(copyBlock)).toBe(
      "Copy App.svelte -> App.svelte",
    );
    expect(visualToolCommandResultBadges(copyBlock)).toEqual([
      {
        label: "2 files",
        tone: "neutral",
        title: "2 files copied",
      },
    ]);

    const moveBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: "mv old-name.ts new-name.ts" },
    };
    expect(visualToolPreviewText(moveBlock)).toBe(
      "Move old-name.ts -> new-name.ts",
    );
    expect(visualToolCommandResultBadges(moveBlock)).toEqual([
      {
        label: "2 files",
        tone: "neutral",
        title: "2 files moved",
      },
    ]);
  });

  it("keeps mkdir folder chips when a command chain has an image transform", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "mkdir -p tests/unit/fixtures/materialx-paths/renders && magick tests/unit/fixtures/materialx-paths/source.png tests/unit/fixtures/materialx-paths/renders/output.png",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Create folder renders · Convert image source.png -> output.png",
    );
    expect(visualToolPreviewParts(block)[1]).toEqual({
      kind: "path",
      text: "renders",
      path: "tests/unit/fixtures/materialx-paths/renders",
      range: "",
    });
  });

  it("summarizes image conversion commands with clickable input and output paths", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "magick /tmp/custom-nodedef-voronoi-2.png -crop 900x650+575+135 -resize 420x303 /tmp/custom-nodedef-voronoi-crop.png",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Convert image custom-nodedef-voronoi-2.png -> custom-nodedef-voronoi-crop.png",
    );
    expect(visualToolPreviewParts(block)).toEqual([
      { kind: "text", text: "Convert image " },
      {
        kind: "path",
        text: "custom-nodedef-voronoi-2.png",
        path: "/tmp/custom-nodedef-voronoi-2.png",
        range: "",
      },
      { kind: "text", text: " -> " },
      {
        kind: "path",
        text: "custom-nodedef-voronoi-crop.png",
        path: "/tmp/custom-nodedef-voronoi-crop.png",
        range: "",
      },
    ]);
    expect(visualToolCallPayloadText(block)).toContain("magick /tmp/custom");
  });

  it("summarizes screenshot and snapshot tools around their output files", () => {
    expect(
      visualToolIconNameForPreview({
        type: "tool_use",
        toolName: "take_screenshot",
        toolInput: {
          filePath: "/tmp/custom-nodedef-canvas.png",
        },
      }),
    ).toBe("take_screenshot");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "take_screenshot",
        toolInput: {
          uid: "3_34",
          filePath: "/tmp/custom-nodedef-canvas.png",
          format: "png",
        },
      }),
    ).toBe("Capture screenshot custom-nodedef-canvas.png");
    expect(
      visualToolPreviewParts({
        type: "tool_use",
        toolName: "take_screenshot",
        toolInput: {
          filePath: "/tmp/custom-nodedef-canvas.png",
        },
      }),
    ).toEqual([
      { kind: "text", text: "Capture screenshot " },
      {
        kind: "path",
        text: "custom-nodedef-canvas.png",
        path: "/tmp/custom-nodedef-canvas.png",
        range: "",
      },
    ]);
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "take_snapshot",
        toolInput: {
          verbose: true,
          filePath: "/tmp/snapshot.txt",
        },
      }),
    ).toBe("Capture snapshot snapshot.txt");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "view_image",
        toolInput: {
          path: "/tmp/custom-nodedef-canvas.png",
        },
      }),
    ).toBe("View image custom-nodedef-canvas.png");
  });

  it("summarizes browser click tools around the action instead of raw JSON", () => {
    const click = {
      type: "tool_use",
      toolName: "click",
      toolInput: {
        uid: "12_45",
        includeSnapshot: true,
      },
    };
    const doubleClick = {
      type: "tool_use",
      toolName: "click",
      toolInput: {
        uid: "12_45",
        dblClick: true,
      },
    };

    expect(visualToolPreviewText(click)).toBe("Click element 12_45");
    expect(visualToolPreviewText(doubleClick)).toBe(
      "Double-click element 12_45",
    );
    expect(visualToolIconNameForPreview(click)).toBe("click");
  });

  it("promotes image-producing tools to inline media blocks", () => {
    const imageGenerationTool = {
      type: "tool_use",
      toolName: "image_generation_call",
      toolUseId: "image-1",
      toolInput: {
        prompt: "a heroic Duberman sticker",
        status: "completed",
      },
    };

    expect(visualToolPreviewText(imageGenerationTool)).toBe("Generate image");
    expect(visualToolIconNameForPreview(imageGenerationTool)).toBe(
      "image_generation",
    );
    expect(visualToolCallPayloadText(imageGenerationTool)).toContain(
      "a heroic Duberman sticker",
    );
    expect(
      visualToolMediaBlocks(imageGenerationTool, {
        type: "tool_result",
        toolName: "image_generation_call",
        toolUseId: "image-1",
        text: JSON.stringify({
          status: "completed",
          savedPath: "/tmp/exec-duberman.png",
        }),
      }),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/exec-duberman.png",
        title: "Generated image",
        toolName: "image_generation_call",
        toolUseId: "image-1",
      }),
    ]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "take_screenshot",
        toolUseId: "shot-1",
        toolInput: {
          uid: "3_34",
          filePath: "/tmp/custom-nodedef-canvas.png",
          format: "png",
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/custom-nodedef-canvas.png",
        title: "Screenshot",
        toolName: "take_screenshot",
        toolUseId: "shot-1",
      }),
    ]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "take_snapshot",
        toolInput: {
          filePath: "/tmp/snapshot.txt",
        },
      }),
    ).toEqual([]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "view_image",
        toolInput: {
          path: "/tmp/custom-nodedef-canvas.png",
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/custom-nodedef-canvas.png",
        title: "Image",
      }),
    ]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          workdir: "/Users/jordan/git/shapes",
          cmd: "magick input.png -crop 128x128 output.webp",
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/Users/jordan/git/shapes/input.png",
        title: "Input image",
      }),
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/Users/jordan/git/shapes/output.webp",
        title: "Output image",
      }),
    ]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          workdir: "/Users/jordan/git/ml-sharp",
          cmd: "mkdir -p outputs/production-regression/interior-12 && cd outputs/production-regression/interior-12 && npx --yes agent-browser --session sharp-corpus upload source.png to @e20",
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/Users/jordan/git/ml-sharp/outputs/production-regression/interior-12/source.png",
        title: "Uploaded image",
      }),
    ]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput:
          'const result = await tools.exec_command({"cmd":"magick input.png output.webp","workdir":"/Users/jordan/git/shapes"});',
      }),
    ).toEqual([
      expect.objectContaining({
        path: "/Users/jordan/git/shapes/input.png",
        title: "Input image",
      }),
      expect.objectContaining({
        path: "/Users/jordan/git/shapes/output.webp",
        title: "Output image",
      }),
    ]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "ssh cloud-staging 'magick /tmp/input.png /tmp/output.webp'",
        },
      }),
    ).toEqual([]);

    expect(
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "magick /tmp/custom-nodedef-voronoi-2.png -crop 900x650+575+13 -resize 420x300 /tmp/custom-nodedef-crop.webp",
        },
      }),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/custom-nodedef-voronoi-2.png",
        title: "Input image",
      }),
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/custom-nodedef-crop.webp",
        title: "Output image",
      }),
    ]);

    expect(
      visualToolMediaBlocks(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "browser-shot-1",
          toolInput: {
            cmd: "npx --yes agent-browser --session mlsharp screenshot /tmp/reference-view2.png",
          },
        },
        {
          type: "tool_result",
          toolUseId: "browser-shot-1",
          text: [
            "Chunk ID: 8185",
            "Wall time: 0.0000 seconds",
            "Process exited with code 0",
            "Output:",
            "✓ Screenshot saved to /tmp/reference-view2.png",
          ].join("\n"),
        },
      ),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/reference-view2.png",
        title: "Screenshot",
        toolName: "exec_command",
        toolUseId: "browser-shot-1",
      }),
    ]);

    expect(
      visualToolMediaBlocks(
        {
          type: "tool_use",
          toolName: "take_screenshot",
          toolUseId: "browser-shot-2",
          toolInput: {},
        },
        {
          type: "tool_result",
          toolUseId: "browser-shot-2",
          text: JSON.stringify({
            message: "Screenshot saved",
            filePath: "/tmp/devtools-shot.webp",
          }),
        },
      ),
    ).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/devtools-shot.webp",
        title: "Screenshot",
      }),
    ]);
  });

  it("keeps variable and command boundaries separate across repeated shell previews", () => {
    const fetch = 'curl https://example.test/asset.png -o "$dir/file.png"';
    const command = 'env -u TOKEN MODE=dev git status --short';
    const first = nicifyCommand(command);
    first.env[0]!.name = "changed";
    const images = (dir: string) => visualToolMediaBlocks({
      type: "tool_use", toolName: "exec_command",
      toolInput: { cmd: `dir=${dir}; ${fetch}` },
    }).map(media => media.path);
    expect(images("/one")).toEqual(["/one/file.png"]);
    expect(images("/two")).toEqual(["/two/file.png"]);
    expect(nicifyCommand(command).env.map(pair => pair.name)).toEqual(["TOKEN", "MODE"]);
    expect(nicifyCommand(command).text).toBe("Check git status");
  });

  it("resolves downloaded image paths from literal shell assignments", () => {
    const images = (cmd: string) =>
      visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cwd: "/tmp/worktree", cmd },
      }).map((media) => media.path);
    const fetch = "curl -fsSL https://example.test/control.jpg -o";
    expect(images(`/bin/zsh -lc 'audit="/tmp/download dir"\n${fetch} "\$audit/control.jpg"\npython3 "$audit/check.py"'`)).toEqual([
      "/tmp/download dir/control.jpg",
    ]);
    expect(images(`mkdir -p tmp; export audit=/tmp/first; ${fetch} "\${audit}/first.jpg"; audit=/tmp/second; ${fetch} "$audit/second.jpg"`)).toEqual([
      "/tmp/first/first.jpg", "/tmp/second/second.jpg",
    ]);
    expect(images(`${fetch} "$unknown/control.jpg"`)).toEqual([]);
    expect(images(`audit=/tmp/only-for-this-command true; ${fetch} "$audit/control.jpg"`)).toEqual([]);
    expect(images(`audit=/tmp/not-expanded; ${fetch} '$audit/control.jpg'`)).toEqual([]);
    expect(images(`audit=/tmp/old; audit=$(mktemp -d); ${fetch} "$audit/control.jpg"`)).toEqual([]);
    expect(images(`audit=/tmp/old; unset audit; ${fetch} "$audit/control.jpg"`)).toEqual([]);
    expect(images(`cd "$unknown"; ${fetch} control.jpg`)).toEqual([]);
    expect(images(`audit=/tmp/first; true || audit=/tmp/wrong; ${fetch} "$audit/control.jpg"`)).toEqual([]);
    expect(images(`audit=/tmp/first && ${fetch} "$audit/control.jpg"`)).toEqual(["/tmp/first/control.jpg"]);
  });

  it("resolves relative downloads from file URL working directories", () => {
    for (const [cwd, path] of [
      ["file:///tmp/work%20tree", "/tmp/work tree/result.jpg"],
      ["file:///C:/Work%20Tree", "C:\\Work Tree\\result.jpg"],
    ]) {
      expect(visualToolMediaBlocks({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cwd, cmd: "curl -fsSL https://example.test/preview.jpg -o result.jpg" },
      }).map(media => media.path)).toEqual([path]);
    }
    expect(visualToolMediaBlocks({
      type: "tool_use",
      toolName: "view_image",
      toolInput: { path: "file:///tmp/work%20tree/result.jpg" },
    }).map(media => media.path)).toEqual(["/tmp/work tree/result.jpg"]);
  });

  it("skips a stale destination when the download itself failed", () => {
    const fetch = "curl -fsSL https://example.test/img.jpg -o /tmp/previous.jpg";
    const images = (cmd: string) => visualToolMediaBlocks(
      { type: "tool_use", toolName: "exec_command", toolInput: { cmd } },
      { type: "tool_result", text: "Chunk ID: fixture\nWall time: 0.1 seconds\nProcess exited with code 22\nOutput:\n" },
    ).map(media => media.path);
    expect(images(fetch)).toEqual([]);
    expect(images(`${fetch} && false`)).toEqual(["/tmp/previous.jpg"]);
  });

  it("uses wget's document destination for image previews instead of its log path", () => {
    const images = (cmd: string) => visualToolMediaBlocks({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd, cwd: "/tmp/worktree" },
    }).map(media => media.path);
    expect(images("wget -O output.jpg https://example.test/preview.jpg")).toEqual(["/tmp/worktree/output.jpg"]);
    expect(images("wget -qOoutput.jpg https://example.test/preview.jpg")).toEqual(["/tmp/worktree/output.jpg"]);
    expect(images("wget --output-document=output.jpg --output-file=run.jpg https://example.test/preview.jpg")).toEqual(["/tmp/worktree/output.jpg"]);
    expect(images("wget -o run.jpg https://example.test/preview.jpg")).toEqual([]);
    expect(images("curl -fsSLo output.jpg https://example.test/preview.jpg")).toEqual(["/tmp/worktree/output.jpg"]);
  });

  it("summarizes curl fetch commands around the URL", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "curl -sS -D - -o /tmp/sampler-root.html --max-time 10 http://100.64.100.46:46100/sampler/auth/sign-in",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Fetch 100.64.100.46:46100/sampler/auth/sign-in to sampler-root.html",
    );
    expect(visualToolPreviewParts(block)).toEqual([
      { kind: "text", text: "Fetch " },
      {
        kind: "resource",
        resourceKind: "url",
        text: "100.64.100.46:46100/sampler/auth/sign-in",
        target: "http://100.64.100.46:46100/sampler/auth/sign-in",
      },
      { kind: "text", text: " to " },
      {
        kind: "path",
        text: "sampler-root.html",
        path: "/tmp/sampler-root.html",
        range: "",
      },
    ]);
    expect(visualToolCallPayloadText(block)).toContain("curl -sS");
  });

  it("summarizes curl retry loops as wait-for-url checks", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "for i in {1..30}; do curl -fsS http://100.64.100.46:18088/health && exit 0; sleep 2; done; exit 1",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Wait for 100.64.100.46:18088/health",
    );
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "resource",
      resourceKind: "url",
      text: "100.64.100.46:18088/health",
      target: "http://100.64.100.46:18088/health",
    });
    expect(visualToolCallPayloadText(block)).toContain("for i in {1..30}");
  });

  it("summarizes file loops over checker commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'for f in catmull_clark_cube.usda catmull_clark_facevarying_st.usda catmull_clark_lefthanded.usda; do usdchecker "$f"; done',
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Check USD files catmull_clark_cube.usda, catmull_clark_facevarying_st.usda, catmull_clark_lefthanded.usda",
    );
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "catmull_clark_cube.usda",
      path: "catmull_clark_cube.usda",
      range: "",
    });
    expect(visualPathPreviewTargets(["catmull_clark_cube.usda"])).toEqual([
      {
        kind: "path",
        text: "catmull_clark_cube.usda",
        path: "catmull_clark_cube.usda",
        range: "",
      },
    ]);
  });

  it("shows fetch result size and failures from paired command output", () => {
    const curl = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "curl -fsS https://example.com/status.json",
      },
    };

    expect(
      visualToolFetchResultBadges(curl, {
        type: "tool_result",
        text: 'Chunk ID: c1\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 1\nOutput:\n{"ok":true}',
      }),
    ).toEqual([
      {
        label: "11 B",
        tone: "neutral",
        title: "11 bytes fetched",
      },
    ]);

    expect(
      visualToolFetchResultBadges(curl, {
        type: "tool_result",
        text: "Chunk ID: c2\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\nHTTP/1.1 200 OK\ncontent-length: 1536\n\n",
      }),
    ).toEqual([
      {
        label: "1.5 KB",
        tone: "neutral",
        title: "1,536 bytes fetched",
      },
    ]);

    expect(
      visualToolFetchResultBadges(curl, {
        type: "tool_result",
        text: "Chunk ID: c3\nWall time: 0.1000 seconds\nProcess exited with code 22\nOriginal token count: 0\nOutput:",
      }),
    ).toEqual([
      {
        label: "exit 22",
        tone: "danger",
        title: "Fetch command failed",
      },
    ]);

    expect(
      visualToolFetchResultBadges(curl, {
        type: "tool_result",
        text: "Chunk ID: c4\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:",
      }),
    ).toEqual([
      {
        label: "no result",
        tone: "danger",
        title: "Fetch command completed without visible response data",
      },
    ]);

    expect(
      visualToolFetchResultBadges(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: {
            cmd: "curl -fsS -o /tmp/status.json https://example.com/status.json",
          },
        },
        {
          type: "tool_result",
          text: "Chunk ID: c5\nWall time: 0.1000 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:",
        },
      ),
    ).toEqual([]);
  });

  it("summarizes wget fetch commands", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "wget --timeout 5 https://example.com/status.json",
        },
      }),
    ).toBe("Fetch example.com/status.json");
  });

  it("lifts inline env assignments out of command previews", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "PORT=5199 npm run start",
      },
    };

    expect(visualToolPreviewText(block)).toBe("npm run start");
    expect(visualToolEnvSummaryLabel(block)).toBe("ENV");
    expect(visualToolEnvTooltipText(block)).toBe("PORT=5199");
    expect(visualToolEnvAssignments(block)).toEqual([
      { name: "PORT", value: "5199" },
    ]);
    expect(visualToolCallPayloadText(block)).toContain("PORT=5199");
  });

  it("lifts zsh-wrapped inline env assignments out of command previews", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/bin/zsh -lc 'PORT=5199 VITE_HOST=0.0.0.0 npm run start'",
      },
    };

    expect(visualToolPreviewText(block)).toBe("npm run start");
    expect(visualToolLauncherLabel(block)).toBe("zsh");
    expect(visualToolEnvSummaryLabel(block)).toBe("ENV");
    expect(visualToolEnvTooltipText(block)).toBe(
      "PORT=5199\nVITE_HOST=0.0.0.0",
    );
    expect(visualToolEnvAssignments(block)).toEqual([
      { name: "PORT", value: "5199" },
      { name: "VITE_HOST", value: "0.0.0.0" },
    ]);
  });

  it("lifts exported inline env assignments out of command previews", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "export AGENT_BROWSER_SESSION=sampler-path-cookie-$(date +%s) npx --yes agent-browser open 'http://localhost:5173/sampler/auth/sign-in'",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Open browser localhost:5173/sampler/auth/sign-in",
    );
    expect(visualToolEnvSummaryLabel(block)).toBe("ENV");
    expect(visualToolEnvTooltipText(block)).toBe(
      "AGENT_BROWSER_SESSION=sampler-path-cookie-$(date +%s)",
    );
    expect(visualToolEnvAssignments(block)).toEqual([
      {
        name: "AGENT_BROWSER_SESSION",
        value: "sampler-path-cookie-$(date +%s)",
      },
    ]);
  });

  it("lifts env wrapper assignments out of chained command previews", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "mkdir -p thumbnails && env PXR_PLUGINPATH_NAME=/Users/jordan/OpenUSD-26.05-native/plugin/usd PYTHONPATH=/Users/jordan/OpenUSD-26.05-native/lib/python usdrecord --imageWidth 420 --camera Camera usd-wasm/tests/fixtures/custom_geomprops.usdshade.usda usd-wasm/tests/fixtures/thumbnails/custom.png",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Create folder thumbnails · usdrecord --imageWidth 420 --camera Camera usd-wasm/tests/fixtures/custom_geomprops.usdshade.usda usd-wasm/tests/fixtures/thumbnails/custom.png",
    );
    expect(visualToolEnvSummaryLabel(block)).toBe("ENV");
    expect(visualToolEnvAssignments(block)).toEqual([
      {
        name: "PXR_PLUGINPATH_NAME",
        value: "/Users/jordan/OpenUSD-26.05-native/plugin/usd",
      },
      {
        name: "PYTHONPATH",
        value: "/Users/jordan/OpenUSD-26.05-native/lib/python",
      },
    ]);
    expect(visualToolEnvTooltipText(block)).toBe(
      "PXR_PLUGINPATH_NAME=/Users/jordan/OpenUSD-26.05-native/plugin/usd\nPYTHONPATH=/Users/jordan/OpenUSD-26.05-native/lib/python",
    );
    expect(visualToolPreviewParts(block)[1]).toEqual({
      kind: "path",
      text: "thumbnails",
      path: "thumbnails",
      range: "",
    });
  });

  it("summarizes CMake configure commands and lifts flags into a compact badge", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/opt/homebrew -DABSL_PROPAGATE_CXX_STD=ON",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Configure CMake . -> build");
    expect(visualToolConfigSummaryLabel(block)).toBe("6 FLAGS");
    expect(visualToolConfigTooltipText(block)).toBe(
      "SOURCE=.\nBUILD=build\nGENERATOR=Ninja\nCMAKE_BUILD_TYPE=Release\nCMAKE_PREFIX_PATH=/opt/homebrew\nABSL_PROPAGATE_CXX_STD=ON",
    );
    expect(visualToolConfigAssignments(block)).toEqual([
      { name: "SOURCE", value: "." },
      { name: "BUILD", value: "build" },
      { name: "GENERATOR", value: "Ninja" },
      { name: "CMAKE_BUILD_TYPE", value: "Release" },
      { name: "CMAKE_PREFIX_PATH", value: "/opt/homebrew" },
      { name: "ABSL_PROPAGATE_CXX_STD", value: "ON" },
    ]);
    expect(visualToolCallPayloadText(block)).toContain("cmake -S");
  });

  it("summarizes plain CMake build commands without configure flags", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "cmake --build build --target install",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Build CMake build");
    expect(visualToolConfigAssignments(block)).toEqual([]);
  });

  it("summarizes agent-browser CLI commands as browser actions", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx agent-browser --session obj-debug console",
        },
      }),
    ).toBe("Check console messages");
    expect(
      visualToolIconNameForPreview({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx agent-browser --session obj-debug console",
        },
      }),
    ).toBe("list_console_messages");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx agent-browser --session obj-debug snapshot -i && npx agent-browser --session obj-debug console",
        },
      }),
    ).toBe("Capture browser snapshot (interactive) · Check console messages");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx agent-browser --session obj-debug click @e8 && npx agent-browser --session obj-debug snapshot -i",
        },
      }),
    ).toBe(
      "Click browser element @e8 · Capture browser snapshot (interactive)",
    );
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx --yes agent-browser --session mlsharp upload @e20 /Users/jordan/Downloads/round_of_57/03_lanczos_4k/06.png && npx --yes agent-browser --session mlsharp snapshot -i",
        },
      }),
    ).toBe("Upload 06.png to @e20 · Capture browser snapshot (interactive)");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx --yes agent-browser --session mlsharp wait 110000",
        },
      }),
    ).toBe("Wait for browser 110s");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "npx --yes agent-browser --session mlsharp get text body",
        },
      }),
    ).toBe("Read browser body text");
    const delayedRead = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sleep 25 AGENT_BROWSER_CONTENT_BOUNDARIES=1 npx agent-browser --cdp 9333 get text '#status'",
      },
    };
    expect(visualToolPreviewText(delayedRead)).toBe(
      "Wait for 25s · Read browser #status text",
    );
    expect(visualToolEnvAssignments(delayedRead)).toEqual([
      { name: "AGENT_BROWSER_CONTENT_BOUNDARIES", value: "1" },
    ]);

    const sessionNameHelpSearch = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "npx agent-browser --session-name fastvid-trim-repro --help | rg -n 'drag|mouse' | head -20",
      },
    };
    expect(visualToolPreviewText(sessionNameHelpSearch)).toBe(
      'Search agent-browser help for "drag|mouse"',
    );
    expect(visualToolIconNameForPreview(sessionNameHelpSearch)).toBe("search");

    const mouseChain = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "npx agent-browser --session-name fastvid-trim-repro mouse move 1134 870 && npx agent-browser --session-name fastvid-trim-repro mouse drag 25",
      },
    };
    expect(visualToolPreviewText(mouseChain)).toBe(
      "Move browser mouse to 1134,870 · Drag browser element 25",
    );
    expect(visualToolIconNameForPreview(mouseChain)).toBe("click");

    const delayedRemoteRead = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sleep 30; ssh -o BatchMode=yes cloud-staging 'cd /srv/app && sed -n \"1,40p\" logs/current.log'",
      },
    };
    expect(visualToolPreviewText(delayedRemoteRead)).toBe(
      "Wait for 30s · Read current.log:1-40",
    );

    const evalBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "npx --yes agent-browser --session sf3d-quicklook eval '(async()=>{const {ModelPreviewRenderer}=await import(\"/src/three/ModelPreviewRenderer.js\"); await window.refreshPreview();})()'",
      },
    };
    expect(visualToolPreviewText(evalBlock)).toBe("Run browser script");
    expect(visualToolIconNameForPreview(evalBlock)).toBe("evaluate_script");
    expect(visualToolInlineScriptLanguageLabel(evalBlock)).toBe("JavaScript");
    expect(visualToolInlineScriptPreviewText(evalBlock)).toContain(
      "const {ModelPreviewRenderer}",
    );
    expect(visualToolInlineScript(evalBlock)?.code).toContain(
      "await window.refreshPreview();",
    );
  });

  it("summarizes namespaced agent-browser sessions and extension workflows", () => {
    const inspectionChain = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "agent-browser --namespace needlecft --session apple-ext eval 'document.title'\nagent-browser --namespace needlecft --session apple-ext wait 30000\nagent-browser --namespace needlecft --session apple-ext screenshot --path /tmp/apple-resources.png",
      },
    };
    expect(visualToolPreviewText(inspectionChain)).toBe(
      "Run browser script · Wait for browser 30s · Capture browser screenshot apple-resources.png",
    );
    expect(visualToolInlineScriptLanguageLabel(inspectionChain)).toBe(
      "JavaScript",
    );
    expect(visualToolCommandNicifierCoverage(inspectionChain)).toMatchObject({
      fullyNicified: true,
      kinds: ["browser", "browser", "browser"],
    });

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "agent-browser --namespace needlecft --session apple-ext --executable-path '/Applications/Chrome for Testing' --extension dist --headed open about:blank",
        },
      }),
    ).toBe("Open browser about:blank");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "agent-browser --namespace needlecft --session apple-ext tab new\nagent-browser --namespace needlecft --session apple-ext tab list\nagent-browser --namespace needlecft --session apple-ext tab t1\nagent-browser --namespace needlecft --session apple-ext errors",
        },
      }),
    ).toBe(
      "Open browser tab · List browser tabs · Switch to browser tab t1 · Check browser errors",
    );

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "agent-browser session list\nagent-browser doctor\nagent-browser install\nagent-browser --namespace needlecft --session apple-ext get cdp-url",
        },
      }),
    ).toBe(
      "List browser sessions · Check browser setup · Install browser · Read browser CDP URL",
    );
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: "agent-browser --help" },
      }),
    ).toBe("Show agent-browser help");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: 'agent-browser skills get core --full | rg -n "executable|extension|launch|browser" | head -80',
        },
      }),
    ).toBe(
      'Search agent-browser core skill for "executable|extension|launch|browser"',
    );
  });

  it("summarizes agent-browser interaction, recording, and profiling commands", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "agent-browser --session primitive-defaults find text Primitive Defaults Test click\nagent-browser --session particle-regression find role button click --name MeshBasicMaterial\nagent-browser --session type-resolution-audit hover '.property .label'",
        },
      }),
    ).toBe(
      'Click browser text "Primitive Defaults Test" · Click browser button "MeshBasicMaterial" · Hover browser element .property .label',
    );

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "agent-browser --session apple viewport 1440 900\nagent-browser --session apple scrollintoview '[aria-label=viewer]'\nagent-browser --session apple addinitscript tools/capture.js",
        },
      }),
    ).toBe(
      "Emulate 1440x900 · Scroll browser element [aria-label=viewer] into view · Load browser init script capture.js",
    );

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "agent-browser --session apple record start captures/repro.webm\nagent-browser --session apple record stop\nagent-browser --session apple trace start\nagent-browser --session apple trace stop captures/repro.zip\nagent-browser --session apple profiler start\nagent-browser --session apple profiler stop captures/repro.cpuprofile",
        },
      }),
    ).toBe(
      "Start browser recording to repro.webm · Stop browser recording · Start browser trace · Stop browser trace to repro.zip · Start browser profiler · Stop browser profiler to repro.cpuprofile",
    );
  });

  it("summarizes database shell commands after ssh and docker wrappers", () => {
    const postgres = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh -i '/Users/jordan/Library/CloudStorage/GoogleDrive-build@example.test/My Drive/xx/sample-server-key' -o BatchMode=yes root@server.internal.example.com 'docker exec coolify-db psql -U coolify -d coolify -Atc \"select status,created_at,updated_at from application_deployment_queues order by created_at desc limit 5\"'",
      },
    };
    expect(visualToolPreviewText(postgres)).toBe(
      "Query PostgreSQL coolify select status,created_at,updated_at from application_deployment_queues order by created_at desc limit 5",
    );
    expect(visualToolIconNameForPreview(postgres)).toBe("database");

    const loopedPostgres = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh -o BatchMode=yes root@server.internal.example.com 'for i in 1 2 3 4 5 6; do docker exec coolify-db psql -U coolify -d coolify -Atc \"select status,created_at,updated_at from application_deployment_queues order by created_at desc limit 5\"; done'",
      },
    };
    expect(visualToolPreviewText(loopedPostgres)).toBe(
      "Query PostgreSQL coolify select status,created_at,updated_at from application_deployment_queues order by created_at desc limit 5 · 6 runs",
    );
    expect(visualToolIconNameForPreview(loopedPostgres)).toBe("database");

    const sqlite = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sqlite3 data/auth.sqlite '.tables' && sqlite3 data/auth.sqlite 'select id,userId,token,expiresAt from session limit 3;'",
      },
    };
    expect(visualToolPreviewText(sqlite)).toBe(
      "Query SQLite auth.sqlite .tables · Query SQLite auth.sqlite select id,userId,token,expiresAt from session limit 3",
    );

    const mysql = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "mysql -u root -D app -e 'show tables'",
      },
    };
    expect(visualToolPreviewText(mysql)).toBe("Query MySQL app show tables");
  });

  it("summarizes CMake configure commands after newline-separated setup", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "perl -pi -e 's#old#new#g' $(rg -l old src)\ncmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/opt/homebrew",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "perl -pi -e 's#old#new#g' $(rg -l old src) · Configure CMake . -> build",
    );
    expect(visualToolConfigSummaryLabel(block)).toBe("5 FLAGS");
  });

  it("normalizes ssh launch wrappers before previewing remote file reads", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/bin/zsh -lc \"ssh -o BatchMode=yes -o ConnectTimeout=8 cloud-staging 'cd /data/coolify/applications/vk4800s4gookog480gc0g0s0 && sed -n '\\''1,40p'\\'' compose-pr-34.yaml'\"",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Read compose-pr-34.yaml:1-40");
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "compose-pr-34.yaml:1-40",
      path: "/data/coolify/applications/vk4800s4gookog480gc0g0s0/compose-pr-34.yaml",
      range: ":1-40",
    });
    expect(visualToolLauncherLabel(block)).toBe("zsh");
    expect(visualToolRemoteHostLabel(block)).toBe("cloud-staging");
    expect(visualToolCallPayloadText(block)).toContain("ssh -o BatchMode=yes");
  });

  it("summarizes ssh local tunnel commands", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh -N -L 45101:127.0.0.1:45100 build-win",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Open tunnel localhost:45101 -> build-win:45100",
    );
    expect(visualToolIconNameForPreview(block)).toBe("port_check");
    expect(visualToolCallPayloadText(block)).toContain(
      "ssh -N -L 45101:127.0.0.1:45100 build-win",
    );

    const boundBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh -fN -L 0.0.0.0:45101:localhost:45100 user@build-win",
      },
    };

    expect(visualToolPreviewText(boundBlock)).toBe(
      "Open tunnel *:45101 -> build-win:45100",
    );
  });

  it("summarizes scp transfers without noisy ssh options", () => {
    const uploadBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "scp -q -o BatchMode=yes -o IdentitiesOnly=yes -i '/Users/jordan/Library/CloudStorage/GoogleDrive-build@example.test/My Drive/xx/samplekey/id_ed25519' /tmp/demo-auth.html root@100.64.10.67:/tmp/demo-auth.html",
      },
    };

    expect(visualToolPreviewText(uploadBlock)).toBe(
      "Upload demo-auth.html to 100.64.10.67:demo-auth.html",
    );
    expect(visualToolRemoteHostLabel(uploadBlock)).toBe("100.64.10.67");
    expect(visualToolIconNameForPreview(uploadBlock)).toBe("upload_file");
    expect(visualToolPreviewParts(uploadBlock)).toContainEqual({
      kind: "path",
      text: "demo-auth.html",
      path: "/tmp/demo-auth.html",
      range: "",
    });
    expect(visualToolCallPayloadText(uploadBlock)).toContain(
      "IdentitiesOnly=yes",
    );

    const downloadBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "scp -P 2222 deploy@cloud-staging:/var/log/app.log ./app.log",
      },
    };
    expect(visualToolPreviewText(downloadBlock)).toBe(
      "Download app.log from cloud-staging:app.log",
    );
    expect(visualToolRemoteHostLabel(downloadBlock)).toBe("cloud-staging");
    expect(visualToolIconNameForPreview(downloadBlock)).toBe("download_file");
  });

  it("summarizes PowerShell file reads over ssh as remote path chips", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh build-win 'cd /d E:\\git\\sampler && powershell -NoProfile -Command \"(Get-Content frontend\\src\\App.svelte -TotalCount 80)\"'",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Read App.svelte:1-80");
    expect(visualToolRemoteHostLabel(block)).toBe("build-win");
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "App.svelte:1-80",
      path: "E:\\git\\sampler\\frontend\\src\\App.svelte",
      range: ":1-80",
    });
  });

  it("summarizes PowerShell drive and directory inspection over ssh", () => {
    const drivesBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh build-win 'Get-PSDrive -PSProvider FileSystem | Format-Table -AutoSize Name,Root,Used,Free'",
      },
    };
    expect(visualToolPreviewText(drivesBlock)).toBe("Check Windows drives");
    expect(visualToolRemoteHostLabel(drivesBlock)).toBe("build-win");

    const directoriesBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh build-win 'Get-ChildItem -Path C:\\,D:\\,E:\\ -Directory -ErrorAction SilentlyContinue | Select-Object FullName'",
      },
    };
    expect(visualToolPreviewText(directoriesBlock)).toBe(
      "Read directories C:, D:, E:",
    );
    expect(visualToolPreviewParts(directoriesBlock)).toContainEqual({
      kind: "path",
      text: "D:",
      path: "D:\\",
      range: "",
    });
    expect(visualToolRemoteHostLabel(directoriesBlock)).toBe("build-win");
  });

  it("summarizes PowerShell process inspection after launcher normalization", () => {
    const localWrapperBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'powershell.exe -NoProfile -Command "Get-Process -Id 23836 | Select-Object Id,MainWindowTitle,StartTime,CPU,WorkingSet64 | Format-List"',
      },
    };
    expect(visualToolPreviewText(localWrapperBlock)).toBe(
      "Check process 23836",
    );
    expect(visualToolLauncherLabel(localWrapperBlock)).toBe("powershell");

    const processByIdBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh build-win 'Get-Process -Id 23836 | Select-Object Id,MainWindowTitle,StartTime,CPU,WorkingSet64 | Format-List'",
      },
    };
    expect(visualToolPreviewText(processByIdBlock)).toBe("Check process 23836");
    expect(visualToolRemoteHostLabel(processByIdBlock)).toBe("build-win");

    const processWithSetupBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh build-win 'Get-Process -Id 23836 | Select-Object Id,MainWindowHandle,Responding,Path | Format-List; Add-Type -AssemblyName UIAutomationClient'",
      },
    };
    expect(visualToolPreviewText(processWithSetupBlock)).toBe(
      "Check process 23836",
    );

    const processSearchBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'ssh build-win \'Get-CimInstance Win32_Process | Where-Object { $_.Name -like "*Lampe*" -or $_.ExecutablePath -like "*Lampe*" }\'',
      },
    };
    expect(visualToolPreviewText(processSearchBlock)).toBe(
      'Check processes for "Lampe"',
    );
    expect(visualToolRemoteHostLabel(processSearchBlock)).toBe("build-win");
  });

  it("summarizes host and GPU diagnostics over ssh", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh build-win 'hostname && uname -a && nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader'",
      },
    };
    expect(visualToolPreviewText(block)).toBe(
      "Check host name · Check system info · Check GPU info",
    );
    expect(visualToolRemoteHostLabel(block)).toBe("build-win");
    expect(visualToolIconNameForPreview(block)).toBe("process_check");
  });

  it("normalizes ssh launch wrappers before previewing remote searches", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ssh deploy@cloud-staging 'cd /srv/app && rg -n \"needle\" packages'",
      },
    };

    expect(visualToolPreviewText(block)).toBe('Search packages for "needle"');
    expect(visualToolRemoteHostLabel(block)).toBe("cloud-staging");
  });

  it("normalizes docker compose exec wrappers before previewing container reads", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "docker compose -f nextcloud/docker-compose.yaml exec -T nextcloud sh -lc \"cd /var/www/html && sed -n '450,525p' custom_apps/integration_openai/lib/Config.php\"",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Read Config.php:450-525");
    expect(visualToolRemoteHostLabel(block)).toBe("docker nextcloud");
  });

  it("normalizes docker exec wrappers before previewing container searches", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "docker exec -i coolify sh -lc \"grep -RIn 'tts_url' config\"",
      },
    };

    expect(visualToolPreviewText(block)).toBe('Search config for "tts_url"');
    expect(visualToolRemoteHostLabel(block)).toBe("docker coolify");
  });

  it("summarizes Docker container checks and nearby container directory reads", () => {
    const checkBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "docker ps --format '{{.Names}} {{.Image}} {{.Ports}}' | rg 'open-webui|ollama'",
      },
    };

    expect(visualToolPreviewText(checkBlock)).toBe(
      'Check containers for "open-webui|ollama"',
    );
    expect(visualToolIconNameForPreview(checkBlock)).toBe("process_check");

    const readBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "docker exec fhir-patient-journey-open-webui-1 sh -lc 'cd /app/backend && ls -lah data && find data -maxdepth 2 -type f | sort'",
      },
    };

    expect(visualToolPreviewText(readBlock)).toBe("Read directory data");
    expect(visualToolRemoteHostLabel(readBlock)).toBe(
      "docker fhir-patient-journey-open-webui-1",
    );
    expect(visualToolPreviewParts(readBlock)).toContainEqual({
      kind: "path",
      text: "data",
      path: "/app/backend/data",
      range: "",
    });
  });

  it("summarizes combined sed reads as one readable preview", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,70p' usd-wasm/src/types/hydra.d.ts && sed -n '35,60p' usd-wasm/src/types/bindings.d.ts",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Read hydra.d.ts:1-70, bindings.d.ts:35-60",
    );
  });

  it("keeps enough parent path when read filenames are ambiguous", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,80p' src/routes/pageA/+page.svelte && sed -n '1,80p' src/routes/pageB/+page.svelte",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Read pageA/+page.svelte:1-80, pageB/+page.svelte:1-80",
    );
    expect(visualToolPreviewParts(block)).toEqual([
      { kind: "text", text: "Read " },
      {
        kind: "path",
        text: "pageA/+page.svelte:1-80",
        path: "src/routes/pageA/+page.svelte",
        range: ":1-80",
      },
      { kind: "text", text: ", " },
      {
        kind: "path",
        text: "pageB/+page.svelte:1-80",
        path: "src/routes/pageB/+page.svelte",
        range: ":1-80",
      },
    ]);
  });

  it("keeps parent context for conventional filenames", () => {
    const skillRead = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,220p' /Users/jordan/.agents/skills/agent-browser/SKILL.md",
      },
    };
    const routeRead = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,90p' src/routes/dashboard/+page.svelte",
      },
    };
    const packageRead = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "cat packages/ui/package.json",
      },
    };

    expect(visualToolPreviewText(skillRead)).toBe(
      "Read agent-browser/SKILL.md:1-220",
    );
    expect(visualToolPreviewParts(skillRead)).toEqual([
      { kind: "text", text: "Read " },
      {
        kind: "path",
        text: "agent-browser/SKILL.md:1-220",
        path: "/Users/jordan/.agents/skills/agent-browser/SKILL.md",
        range: ":1-220",
      },
    ]);
    expect(visualToolPreviewText(routeRead)).toBe(
      "Read dashboard/+page.svelte:1-90",
    );
    expect(visualToolPreviewText(packageRead)).toBe("Read ui/package.json");
  });

  it("summarizes mixed read and search chains without hiding the raw command", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,90p' src/conversionFamilies.ts && rg -n \"needle-engine-usdc|geometryBackend\"",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      'Read conversionFamilies.ts:1-90 · Search for "needle-engine-usdc|geometryBackend"',
    );
    expect(visualToolPreviewParts(block)).toEqual([
      { kind: "text", text: "Read " },
      {
        kind: "path",
        text: "conversionFamilies.ts:1-90",
        path: "src/conversionFamilies.ts",
        range: ":1-90",
      },
      { kind: "text", text: " · " },
      { kind: "text", text: "Search " },
      { kind: "text", text: 'for "needle-engine-usdc|geometryBackend"' },
    ]);
    expect(visualToolCallPayloadText(block)).toContain("sed -n");
  });

  it("shows visible result counts for search commands with paired output", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'rg -n "get(By|AllBy|queryBy)(Text|Role).*name:" packages/ui/test',
      },
    };
    const result = {
      type: "tool_result",
      toolName: "exec_command",
      text: [
        "Chunk ID: abc123 Wall time: 0.1000 seconds Process exited with code 0 Original token count: 12 Output:",
        "packages/ui/test/a.test.ts:12:expect(getByRole('button', { name: 'Save' }))",
        "packages/ui/test/b.test.ts:44:expect(queryByText('Done'))",
        "",
      ].join("\n"),
    };

    expect(visualToolPreviewText(block)).toBe(
      'Search test for "get(By|AllBy|queryBy)(Text|Role).*name:"',
    );
    expect(visualToolCommandResultBadges(block, result)).toEqual([
      {
        label: "2 results",
        tone: "neutral",
        title: "2 visible search results",
      },
    ]);
  });

  it("shows no results for successful empty search output", () => {
    expect(
      visualToolCommandResultBadges(
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: { cmd: 'rg -n "missing" src' },
        },
        {
          type: "tool_result",
          toolName: "exec_command",
          text: "Chunk ID: abc123 Wall time: 0.1000 seconds Process exited with code 0 Original token count: 0 Output:",
        },
      ),
    ).toEqual([
      {
        label: "no results",
        tone: "neutral",
        title: "Search returned no visible result lines",
      },
    ]);
  });

  it("shows console warning and error badges for agent-browser console output", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "npx --yes agent-browser --session needle-playable console",
      },
    };
    const result = {
      type: "tool_result",
      toolName: "exec_command",
      text: [
        "Chunk ID: abc123 Wall time: 0.7334 seconds Process exited with code 0 Original token count: 180 Output:",
        "[debug] booted",
        "[warning] Camera fit size is zero",
        "[warn] Deprecated material option",
        "[error] Failed to load asset",
        "",
      ].join("\n"),
    };

    expect(visualToolPreviewText(block)).toBe("Check console messages");
    expect(visualToolCommandResultBadges(block, result)).toEqual([
      {
        label: "✕1",
        tone: "danger",
        title: "1 console error",
      },
      {
        label: "⚠2",
        tone: "warning",
        title: "2 console warnings",
      },
    ]);
  });

  it("shows console badges for JSON console message output", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "npx --yes agent-browser --session needle-playable console --json",
      },
    };
    const result = {
      type: "tool_result",
      toolName: "exec_command",
      text: [
        "Chunk ID: abc123 Wall time: 0.7334 seconds Process exited with code 0 Original token count: 180 Output:",
        "Script completed",
        "Wall time 1.1 seconds",
        'Output: {"success":true,"data":{"messages":[{"type":"error","text":"boom"},{"type":"warning","text":"careful"},{"type":"log","text":"ok"}]},"error":null}',
      ].join("\n"),
    };

    expect(visualToolCommandResultBadges(block, result)).toEqual([
      {
        label: "✕1",
        tone: "danger",
        title: "1 console error",
      },
      {
        label: "⚠1",
        tone: "warning",
        title: "1 console warning",
      },
    ]);
  });

  it("shows console badges for structured browser console tool output", () => {
    const block = {
      type: "tool_use",
      toolName: "list_console_messages",
      toolInput: {
        pageSize: 100,
        types: ["warn", "error"],
      },
    };
    const result = {
      type: "tool_result",
      toolName: "list_console_messages",
      text: [
        "Wall time: 0.0027 seconds",
        "Output:",
        JSON.stringify([
          {
            type: "text",
            text: [
              "## Console messages",
              "Showing 1-3 of 3 (Page 1 of 1).",
              "msgid=137 [error] Uncaught Svelte error",
              "msgid=146 [warn] Deprecated endpoint",
              "msgid=149 [debug] connected",
            ].join("\n"),
          },
        ]),
      ].join("\n"),
    };

    expect(visualToolPreviewText(block)).toBe(
      "Check console for warnings and errors",
    );
    expect(visualToolCommandResultBadges(block, result)).toEqual([
      {
        label: "✕1",
        tone: "danger",
        title: "1 console error",
      },
      {
        label: "⚠1",
        tone: "warning",
        title: "1 console warning",
      },
    ]);
  });

  it("ignores label-only print commands between read summaries", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "printf '%s\\n' '--- ml-sharp root ---'; sed -n '1,80p' README.md; printf '%s\\n' '--- instructions ---'; sed -n '1,120p' AGENTS.md",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Read README.md:1-80, AGENTS.md:1-120",
    );
    expect(visualToolCallPayloadText(block)).toContain("printf");
  });

  it("ignores setup ls commands before read summaries", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "ls scripts && sed -n '1,240p' scripts/analyze_conversions.py",
        },
      }),
    ).toBe("Read analyze_conversions.py:1-240");
  });

  it("summarizes find commands with name patterns", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "find /Users/jordan/OpenUSD-26.05-native -maxdepth 3 -type f \\( -name '*.py' -o -name '*.h' \\)",
        },
      }),
    ).toBe("Find *.py, *.h in OpenUSD-26.05-native");
    expect(
      visualToolPreviewParts({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "find /Users/jordan/OpenUSD-26.05-native -maxdepth 3 -type f \\( -name '*.py' -o -name '*.h' \\)",
        },
      }),
    ).toEqual([
      { kind: "text", text: "Find *.py, *.h in " },
      {
        kind: "path",
        text: "OpenUSD-26.05-native",
        path: "/Users/jordan/OpenUSD-26.05-native",
        range: "",
      },
    ]);
  });

  it("summarizes directory inspection chains", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "ls -lah && find . -maxdepth 2 -type f | sort",
        },
      }),
    ).toBe("Read directory .");

    const filesBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "ls -l usd-wasm/.cache/usd-three-matrix-status.json usd-wasm/tests/three-matrix/THREE-MATRIX.md",
      },
    };
    expect(visualToolPreviewText(filesBlock)).toBe(
      "Read usd-three-matrix-status.json, THREE-MATRIX.md",
    );
    expect(visualToolPreviewParts(filesBlock)).toContainEqual({
      kind: "path",
      text: "usd-three-matrix-status.json",
      path: "usd-wasm/.cache/usd-three-matrix-status.json",
      range: "",
    });
  });

  it("surfaces inline scripts separately from the raw tool payload", () => {
    const heredocBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "python3 - <<'PY'\nimport json\nprint(json.dumps({'ok': True}))\nPY",
      },
    };

    expect(visualToolPreviewText(heredocBlock)).toBe(
      "import json print(json.dumps({'ok': True}))",
    );
    expect(visualToolInlineScriptLanguageLabel(heredocBlock)).toBe("Python");
    expect(visualToolInlineScriptPreviewText(heredocBlock)).toBe(
      "import json print(json.dumps({'ok': True}))",
    );
    expect(visualToolInlineScript(heredocBlock)).toEqual({
      language: "python",
      title: "Python script",
      code: "import json\nprint(json.dumps({'ok': True}))",
    });
    expect(visualToolCallPayloadText(heredocBlock)).toContain("python3 -");

    const sameLineHeredocBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "TMPDIR=/tmp node <<NODE import { mkdtempSync } from 'node:fs';\nconsole.log(mkdtempSync('treetop-'));\nNODE",
      },
    };
    expect(visualToolPreviewText(sameLineHeredocBlock)).toBe(
      "import { mkdtempSync } from 'node:fs'; console.log(mkdtempSync('treetop-'));",
    );
    expect(visualToolInlineScriptLanguageLabel(sameLineHeredocBlock)).toBe(
      "JavaScript",
    );
    expect(visualToolInlineScript(sameLineHeredocBlock)).toEqual({
      language: "js",
      title: "JavaScript script",
      code: "import { mkdtempSync } from 'node:fs';\nconsole.log(mkdtempSync('treetop-'));",
    });
    expect(visualToolEnvSummaryLabel(sameLineHeredocBlock)).toBe("ENV");

    const evalBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "node -e \"const fs = require('fs'); console.log(fs.existsSync('package.json'));\"",
      },
    };
    expect(visualToolPreviewText(evalBlock)).toBe(
      "const fs = require('fs'); console.log(fs.existsSync('package.json'));",
    );
    expect(visualToolInlineScriptLanguageLabel(evalBlock)).toBe("JavaScript");
    expect(visualToolInlineScript(evalBlock)).toEqual({
      language: "js",
      title: "JavaScript script",
      code: "const fs = require('fs');\nconsole.log(fs.existsSync('package.json'));",
    });

    const directScriptBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "node .codex/skills/session-understanding/scripts/scan-agent-sessions.mjs --days 1 --limit 30",
      },
    };
    expect(visualToolInlineScriptLanguageLabel(directScriptBlock)).toBe(
      "JavaScript",
    );
    expect(visualToolInlineScript(directScriptBlock)).toBeUndefined();
    expect(visualToolPreviewText(directScriptBlock)).toBe(
      "Run JavaScript script scan-agent-sessions.mjs --days 1 --limit 30",
    );
    expect(visualToolPreviewParts(directScriptBlock)).toEqual([
      { kind: "text", text: "Run JavaScript script " },
      {
        kind: "path",
        text: "scan-agent-sessions.mjs",
        path: ".codex/skills/session-understanding/scripts/scan-agent-sessions.mjs",
        range: "",
      },
      { kind: "text", text: " --days 1 --limit 30" },
    ]);
  });

  for (const launcher of [
    "powershell.exe -EncodedCommand",
    "pwsh -ec",
    "PowerShell -enc",
    "pwsh -e",
  ]) {
    it(`displays decoded PowerShell scripts over ssh: ${launcher}`, () => {
      const code =
        "$message = 'Grüße 🌲; still one string'\nWrite-Output $message\nGet-Date -Format o";
      const encoded = Buffer.from(code, "utf16le").toString("base64");
      const command = `zsh -lc "ssh build-host '${launcher} ${encoded}'"`;
      const block = {
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: command },
      };
      expect(visualToolInlineScript(block)).toEqual({
        language: "powershell",
        title: "PowerShell script",
        code,
      });
      expect(visualToolInlineScriptLanguageLabel(block)).toBe("PowerShell");
      expect(visualToolRemoteHostLabel(block)).toBe("build-host");
      expect(visualToolExecutionLayers(block)).toEqual([
        { kind: "shell", label: "Zsh" },
        { kind: "shell", label: "PowerShell" },
      ]);
      expect(nicifyCommand(command)).toMatchObject({
        text: code.replace(/\n/g, " "),
        kinds: ["inline-script"],
        fullyNicified: true,
        unnicifiedParts: [],
        inlineScript: { language: "powershell", code },
      });
      expect(block.toolInput.cmd).toBe(command);
      expect(visualToolCallPayloadText(block)).toContain(encoded);
    });
  }

  it("retains recognized summaries inside encoded PowerShell commands", () => {
    const code = "Get-Content 'C:\\temp\\example.ps1' -TotalCount 12";
    const encoded = Buffer.from(code, "utf16le").toString("base64");
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: `ssh build-host 'powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}'`,
      },
    };
    expect(visualToolPreviewText(block)).toBe("Read example.ps1:1-12");
    expect(visualToolPreviewParts(block)).toContainEqual({
      kind: "path",
      text: "example.ps1:1-12",
      path: "C:\\temp\\example.ps1",
      range: ":1-12",
    });
    expect(visualToolInlineScript(block)).toEqual({
      language: "powershell",
      title: "PowerShell script",
      code,
    });
  });

  it("displays ordinary PowerShell command scripts without changing quoted semicolons", () => {
    const code = "$message = 'a; b'; Write-Output $message";
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: `pwsh -NoProfile -Command "${code}"`,
      },
    };
    expect(visualToolInlineScript(block)).toEqual({
      language: "powershell",
      title: "PowerShell script",
      code,
    });
    expect(visualToolInlineScriptLanguageLabel(block)).toBe("PowerShell");
    expect(visualToolPreviewText(block)).toBe(code);
  });

  it("keeps inner Python scripts readable through encoded PowerShell wrappers", () => {
    const encoded = Buffer.from('python -c "print(123)"', "utf16le").toString(
      "base64",
    );
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: `pwsh -EncodedCommand ${encoded}` },
    };
    expect(visualToolInlineScript(block)).toEqual({
      language: "python",
      title: "Python script",
      code: "print(123)",
    });
    expect(visualToolExecutionLayers(block)).toEqual([
      { kind: "shell", label: "PowerShell" },
      { kind: "runtime", label: "Python" },
    ]);
  });

  it("retains PowerShell setup around nested runtime commands", () => {
    const code =
      "$env:MODE = 'check'\npython -c \"print(123)\"\nWrite-Output 'Finished'";
    const encoded = Buffer.from(code, "utf16le").toString("base64");
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd: `pwsh -EncodedCommand ${encoded}` },
    };
    expect(visualToolInlineScript(block)).toEqual({
      language: "powershell",
      title: "PowerShell script",
      code,
    });
  });

  for (const payload of ["not-base64!", "QQ==", "ANg=", ""]) {
    it(`retains malformed encoded PowerShell input without inventing a script: ${payload}`, () => {
      const command = `powershell -EncodedCommand ${payload}`.trim();
      const block = {
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd: command },
      };
      expect(visualToolInlineScript(block)).toBeUndefined();
      expect(nicifyCommand(command).unnicifiedParts).toContain(command);
      expect(visualToolCallPayloadText(block)).toContain(command);
    });
  }

  it("preserves recursive runtime, WSL, and shell execution layers", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "scp tools/resume_linux.sh build-win:E:/ToolBox/resume_linux.sh\npython3 tools/remote_ps.py <<'PS'\nwsl -d ToolBox -- bash -c 'bash /mnt/e/ToolBox/resume_linux.sh > /mnt/e/ToolBox/resume.log 2>&1'\nPS",
      },
    };

    expect(visualToolInlineScript(block)).toBeUndefined();
    expect(visualToolInlineScriptLanguageLabel(block)).toBe("Python");
    expect(visualToolExecutionLayers(block)).toEqual([
      { kind: "runtime", label: "Python" },
      { kind: "container", label: "WSL · ToolBox" },
      { kind: "shell", label: "Bash" },
    ]);
    expect(visualToolPreviewText(block)).toBe(
      "Upload resume_linux.sh to build-win:resume_linux.sh · Run Shell script resume_linux.sh",
    );
    expect(visualToolRemoteHostLabel(block)).toBe("build-win");
    expect(visualToolCommandNicifierCoverage(block)).toMatchObject({
      executionLayers: [
        { kind: "runtime", label: "Python" },
        { kind: "container", label: "WSL · ToolBox" },
        { kind: "shell", label: "Bash" },
      ],
      fullyNicified: true,
    });

    const setupBeforeWsl = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "python3 tools/remote_ps.py <<'PS'\n$ProgressPreference = 'SilentlyContinue'\nwsl -d ToolBox -- /usr/lib/wsl/lib/nvidia-smi\nPS",
      },
    };
    expect(visualToolExecutionLayers(setupBeforeWsl)).toEqual([
      { kind: "runtime", label: "Python" },
      { kind: "container", label: "WSL · ToolBox" },
    ]);
  });

  it("identifies package script runners inside shell and environment setup", () => {
    const block = (cmd: string) => ({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd },
    });
    const npm = block(
      `/bin/zsh -lc 'stage="$PWD/staging"; cd "$stage"; CI=1 npm run test:package > package.log 2>&1 || { tail -100 package.log; exit 1; }'`,
    );
    expect(visualToolExecutionLayers(npm)).toEqual([
      { kind: "shell", label: "Zsh" },
      { kind: "package-manager", label: "npm" },
    ]);
    expect(visualToolInlineScriptLanguageLabel(npm)).toBe("");
    expect(
      visualToolExecutionLayers(block(
        `/bin/zsh -lc 'cd project; npm run task -- node input.js && echo done'`,
      )),
    ).toEqual([
      { kind: "shell", label: "Zsh" },
      { kind: "package-manager", label: "npm" },
    ]);
    for (const [command, label] of [
      ["npx vitest run", "npx"],
      ["/usr/local/bin/pnpm run check", "pnpm"],
      ["yarn test", "yarn"],
      ["bun run check", "bun"],
      ["bunx playwright test", "bunx"],
      ["npm run task -- node input.js", "npm"],
    ] as const) {
      expect(visualToolExecutionLayers(block(command))).toEqual([
        { kind: "package-manager", label },
      ]);
    }
    expect(
      visualToolExecutionLayers(block("echo 'npm run test:package'")),
    ).toEqual([]);
    expect(
      visualToolExecutionLayers(block("npm test && python tools/check.py")),
    ).toEqual([{ kind: "runtime", label: "Python" }]);
    expect(
      visualToolExecutionLayers(block(
        `/bin/zsh -lc 'npm test && python tools/check.py'`,
      )),
    ).toEqual([
      { kind: "shell", label: "Zsh" },
      { kind: "runtime", label: "Python" },
    ]);
    for (const command of ["bun scripts/check.js", "bun run ./scripts/check.js"]) {
      expect(visualToolExecutionLayers(block(command))).toEqual([
        { kind: "runtime", label: "JavaScript" },
      ]);
    }
  });

  it("names the package manager in test previews, including scoped npm invocations", () => {
    for (const [command, label] of [
      ["pnpm run test:package", "Run pnpm tests test:package"],
      ["yarn test", "Run yarn tests"],
      ["npm --prefix project run test:package", "Run npm tests test:package"],
    ] as const) {
      expect(nicifyCommand(command).text).toBe(label);
    }
  });

  it("keeps package-script arguments out of the command preview and language badges", () => {
    const block = (cmd: string) => ({
      type: "tool_use",
      toolName: "exec_command",
      toolInput: { cmd },
    });
    for (const command of [
      "npm run task -- node input.js",
      "npm --prefix project run task -- node -e hello",
      `/bin/zsh -lc 'cd project; npm run task -- python scripts/check.py'`,
      `cd project && npm run task -- node -e hello`,
    ]) {
      expect(visualToolPreviewText(block(command))).toContain("npm run task");
      expect(visualToolInlineScript(block(command))).toBeUndefined();
      expect(visualToolInlineScriptLanguageLabel(block(command))).toBe("");
    }
    const mixed = block("npm run task -- node -e hello && python -c 'print(42)'");
    expect(visualToolInlineScript(mixed)?.code).toBe("print(42)");
    expect(visualToolInlineScriptLanguageLabel(mixed)).toBe("Python");
    expect(visualToolInlineScriptLanguageLabel(block("npx node scripts/check.js"))).toBe("JavaScript");
    const bun = block("bun run task -- node -e hello");
    expect(visualToolInlineScript(bun)).toBeUndefined();
    expect(visualToolInlineScriptLanguageLabel(bun)).toBe("");
    expect(visualToolInlineScriptLanguageLabel(block("bun run ./scripts/check.js"))).toBe("JavaScript");
  });

  it("shows the executable for runtime commands without an explicit source language", () => {
    for (const [cmd, label] of [["node --test", "Node"], ["bun test", "Bun"]] as const) {
      expect(visualToolExecutionLayers({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: { cmd },
      })).toEqual([{ kind: "runtime", label }]);
    }
  });

  it("summarizes browser tool calls and formats evaluate_script functions", () => {
    const scriptBlock = {
      type: "tool_use",
      toolName: "evaluate_script",
      toolInput: {
        function:
          "async () => {\n  const wait = (ms) => new Promise((r) => setTimeout(r, ms));\n  await wait(50);\n  return document.title;\n}",
      },
    };

    expect(visualToolPreviewText(scriptBlock)).toBe(
      "async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms)); await wait(50); return document.title; }",
    );
    expect(visualToolInlineScriptLanguageLabel(scriptBlock)).toBe("JavaScript");
    expect(visualToolInlineScript(scriptBlock)).toEqual({
      language: "js",
      title: "JavaScript script",
      code: "async () => {\n  const wait = (ms) => new Promise((r) => setTimeout(r, ms));\n  await wait(50);\n  return document.title;\n}",
    });
    expect(visualToolCallPayloadText(scriptBlock)).toContain(
      '"function": "async () =>',
    );

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "navigate_page",
        toolInput: {
          type: "url",
          url: "http://127.0.0.1:5173/?host=three&model=Gingerbread",
        },
      }),
    ).toBe("Navigate to http://127.0.0.1:5173/?host=three&model=Gingerbread");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "navigate_page",
        toolInput: {
          type: "reload",
        },
      }),
    ).toBe("Reload page");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "list_console_messages",
        toolInput: {
          pageSize: 200,
          types: ["warn", "error"],
        },
      }),
    ).toBe("Check console for warnings and errors");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "list_console_messages",
        toolInput: {
          pageSize: 100,
        },
      }),
    ).toBe("Check console messages");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "list_network_requests",
        toolInput: {
          pageSize: 120,
          resourceTypes: ["document", "fetch", "xhr"],
        },
      }),
    ).toBe("Check network requests for documents, fetch, and XHR");
    expect(
      visualToolIconNameForPreview({
        type: "tool_use",
        toolName: "list_network_requests",
        toolInput: {
          resourceTypes: ["fetch"],
        },
      }),
    ).toBe("list_network_requests");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "wait_for",
        toolInput: {
          text: ["Environment", "File", "Select or Drop File"],
        },
      }),
    ).toBe("Wait for Environment, File, Select or Drop File");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "list_pages",
        toolInput: {},
      }),
    ).toBe("List browser pages");
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "emulate",
        toolInput: {
          networkConditions: "Slow 3G",
        },
      }),
    ).toBe("Emulate Slow 3G");
    const terminalReadBlock = {
      type: "tool_use",
      toolName: "read_thread_terminal",
      toolInput: {},
    };
    expect(visualToolPreviewText(terminalReadBlock)).toBe(
      "Read terminal output",
    );
    expect(visualToolIconNameForPreview(terminalReadBlock)).toBe(
      "read_thread_terminal",
    );
  });

  it("summarizes rg searches without hiding the real command", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/bin/zsh -lc 'rg -n \"GetStage\\(\\)\" usd-wasm/src'",
      },
    };

    expect(visualToolPreviewText(block)).toBe('Search src for "GetStage()"');
    expect(visualToolCallPayloadText(block)).toContain("rg -n");

    const pipedSearch = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'rg -n "sf3d-web|Image to 3D" index.html app.html | sed -n "1,180p"',
      },
    };
    expect(visualToolPreviewText(pipedSearch)).toBe(
      'Search index.html, app.html for "sf3d-web|Image to 3D"',
    );
    expect(visualToolIconNameForPreview(pipedSearch)).toBe("search");
  });

  it("normalizes Windows command launch wrappers before previewing commands", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: 'powershell.exe -NoProfile -Command "rg -n \\"GetStage\\(\\)\\" usd-wasm/src"',
        },
      }),
    ).toBe('Search src for "GetStage()"');

    const cmdBlock = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: 'cmd.exe /d /s /c "type packages\\ui\\src\\last-user-message.ts"',
      },
    };
    expect(visualToolPreviewText(cmdBlock)).toBe("Read last-user-message.ts");
    expect(visualToolLauncherLabel(cmdBlock)).toBe("cmd");
  });

  it("summarizes numbered line reads piped through sed", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "/bin/zsh -lc \"nl -ba src/lib/projectModel.js | sed -n '414,424p'\"",
      },
    };

    expect(visualToolPreviewText(block)).toBe("Read projectModel.js:414-424");
    expect(visualToolCallPayloadText(block)).toContain("nl -ba");
  });

  it("summarizes numbered line reads with multiple sed ranges", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "nl -ba pxr/imaging/hdSt/mesh.cpp | sed -n '520,690p;2484,2507p;2633,2668p;2708,2763p;2844,2887p'",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Read mesh.cpp:520-690, mesh.cpp:2484-2507, mesh.cpp:2633-2668, mesh.cpp:2708-2763, mesh.cpp:2844-2887",
    );
    expect(visualToolCallPayloadText(block)).toContain("nl -ba");
  });

  it("summarizes chained numbered line reads piped through sed", () => {
    const block = {
      type: "tool_use",
      toolName: "exec_command",
      toolInput: {
        cmd: "nl -ba /Users/jordan/git/three.js/examples/jsm/transpiler/Transpiler.js | sed -n '1,90p'; nl -ba /Users/jordan/git/three.js/examples/jsm/transpiler/ShaderToyDecoder.js | sed -n '20,80p'",
      },
    };

    expect(visualToolPreviewText(block)).toBe(
      "Read Transpiler.js:1-90, ShaderToyDecoder.js:20-80",
    );
    expect(visualToolCallPayloadText(block)).toContain("nl -ba");
  });

  it("summarizes structured read and grep tool payloads", () => {
    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "Read",
        toolInput: {
          file_path: "packages/ui/src/VisualTranscript.svelte",
          offset: 100,
          limit: 51,
        },
      }),
    ).toBe("Read VisualTranscript.svelte:100-150");

    expect(
      visualToolPreviewText({
        type: "tool_use",
        toolName: "Grep",
        toolInput: {
          pattern: "visualToolPreviewText",
          path: "packages/ui/src",
        },
      }),
    ).toBe('Search src for "visualToolPreviewText"');
  });
});

describe("buildVisualWorkDisplayEntries", () => {
  it("drops assistant role label fragments before thinking rows", () => {
    const roleLabel = {
      message: {
        role: "assistant",
        agent: "codex",
        blocks: [{ type: "text", text: "Codex" }],
      },
      blocks: [{ type: "text", text: "Codex" }],
      messageIndex: 1,
    };
    const thinking = {
      message: {
        role: "assistant",
        agent: "codex",
        blocks: [{ type: "thinking", text: "checking the session" }],
      },
      blocks: [{ type: "thinking", text: "checking the session" }],
      messageIndex: 2,
    };
    const realNote = {
      message: {
        role: "assistant",
        agent: "codex",
        blocks: [{ type: "text", text: "Codex is checking the session." }],
      },
      blocks: [{ type: "text", text: "Codex is checking the session." }],
      messageIndex: 3,
    };

    const entries = buildVisualWorkDisplayEntries([
      roleLabel,
      thinking,
      realNote,
    ]);

    expect(entries.map((entry) => entry.entry.messageIndex)).toEqual([2, 3]);
  });

  it("collapses a delayed adjacent command result with the same tool-use id", () => {
    const toolUse = {
      message: {
        role: "assistant",
        timestamp: "2026-07-02T15:40:00.000Z",
        blocks: [
          { type: "tool_use", toolName: "exec_command", toolUseId: "call-1" },
        ],
      },
      blocks: [
        { type: "tool_use", toolName: "exec_command", toolUseId: "call-1" },
      ],
      messageIndex: 1,
    };
    const toolResult = {
      message: {
        role: "tool",
        timestamp: "2026-07-02T15:40:03.000Z",
        blocks: [
          { type: "tool_result", text: "tests passed", toolUseId: "call-1" },
        ],
      },
      blocks: [
        { type: "tool_result", text: "tests passed", toolUseId: "call-1" },
      ],
      messageIndex: 2,
    };

    const entries = buildVisualWorkDisplayEntries([toolUse, toolResult]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry).toBe(toolUse);
    expect(entries[0]?.pairedResult?.blocks).toEqual([
      {
        type: "tool_result",
        toolName: "exec_command",
        text: "tests passed",
        toolUseId: "call-1",
      },
    ]);
  });

  it("attaches delayed streaming output without an early completion row for a parallel tool", () => {
    const toolUse = (id: string, messageIndex: number) => {
      const blocks = [
        { type: "tool_use", toolName: "exec_command", toolUseId: id },
      ];
      return {
        message: {
          role: "assistant",
          timestamp: "2026-07-02T15:40:00.000Z",
          blocks,
        },
        blocks,
        messageIndex,
      };
    };
    const read = toolUse("read", 0);
    const otherTool = toolUse("other", 1);
    const blocks = [
      {
        type: "tool_result",
        text: "partial output",
        toolUseId: "read",
        streaming: true,
      },
    ];
    const output = {
      message: {
        role: "tool",
        timestamp: "2026-07-02T15:40:03.000Z",
        blocks,
      },
      blocks,
      messageIndex: 2,
    };

    const entries = buildVisualWorkDisplayEntries([read, otherTool, output]);

    expect(entries.map((entry) => entry.entry)).toEqual([read, otherTool]);
    expect(entries[0]?.pairedResult?.blocks).toMatchObject(blocks);
    expect(entries[1]?.pairedResult).toBeUndefined();
  });

  it("attaches generated image media to its tool row instead of a filename row", () => {
    const toolUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "image_generation_call",
            toolUseId: "image-1",
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "image_generation_call",
          toolUseId: "image-1",
        },
      ],
      messageIndex: 1,
    };
    const toolResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            toolName: "image_generation_call",
            toolUseId: "image-1",
            text: "exec-generated.png",
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolName: "image_generation_call",
          toolUseId: "image-1",
          text: "exec-generated.png",
        },
      ],
      messageIndex: 2,
    };
    const generatedMedia = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "media",
            mediaKind: "image",
            path: "/tmp/exec-generated.png",
            toolName: "image_generation_call",
            toolUseId: "image-1",
          },
        ],
      },
      blocks: [
        {
          type: "media",
          mediaKind: "image",
          path: "/tmp/exec-generated.png",
          toolName: "image_generation_call",
          toolUseId: "image-1",
        },
      ],
      messageIndex: 3,
    };

    const entries = buildVisualWorkDisplayEntries([
      toolUse,
      toolResult,
      generatedMedia,
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry).toBe(toolUse);
    expect(entries[0]?.pairedMedia).toEqual(generatedMedia.blocks);
  });

  it("attaches images embedded beside tool output to the visible tool row", () => {
    const toolUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "call-1",
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "call-1",
        },
      ],
      messageIndex: 1,
    };
    const image = {
      type: "media",
      mediaKind: "image",
      url: "/api/session/media?hash=image-1",
      title: "Image",
      toolName: "exec_command",
      toolUseId: "call-1",
    };
    const mixedResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            toolName: "exec_command",
            toolUseId: "call-1",
            text: "Script completed",
          },
          image,
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolName: "exec_command",
          toolUseId: "call-1",
          text: "Script completed",
        },
        image,
      ],
      messageIndex: 2,
    };

    const entries = buildVisualWorkDisplayEntries([toolUse, mixedResult]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry).toBe(toolUse);
    expect(entries[0]?.pairedMedia).toEqual([image]);
  });

  it("shows read-log output at the result point without a duplicate poll-start row", () => {
    const toolUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "write_stdin",
            toolUseId: "call-1",
            toolInput: { session_id: 55249, chars: "" },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "write_stdin",
          toolUseId: "call-1",
          toolInput: { session_id: 55249, chars: "" },
        },
      ],
      messageIndex: 1,
    };
    const toolResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            toolName: "write_stdin",
            toolUseId: "call-1",
            text: "Chunk ID: 07acea\nWall time: 30.0019 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n500/700\n",
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolName: "write_stdin",
          toolUseId: "call-1",
          text: "Chunk ID: 07acea\nWall time: 30.0019 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n500/700\n",
        },
      ],
      messageIndex: 2,
    };

    const entries = buildVisualWorkDisplayEntries([toolUse, toolResult]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry).toBe(toolResult);
    expect(entries[0]?.pairedToolUse).toBe(toolUse);
  });

  it("keeps write_stdin starts visible until read-log output arrives", () => {
    const toolUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "write_stdin",
            toolUseId: "call-1",
            toolInput: { session_id: 55249, chars: "" },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "write_stdin",
          toolUseId: "call-1",
          toolInput: { session_id: 55249, chars: "" },
        },
      ],
      messageIndex: 1,
    };

    const entries = buildVisualWorkDisplayEntries([toolUse]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry).toBe(toolUse);
    expect(entries[0]?.pairedResult).toBeUndefined();
  });

  it("attributes grouped tool results back to their tool use ids", () => {
    const firstToolUse = {
      message: {
        role: "assistant",
        blocks: [{ type: "tool_use", text: "exec_command", toolUseId: "a" }],
      },
      blocks: [{ type: "tool_use", text: "exec_command", toolUseId: "a" }],
      messageIndex: 1,
    };
    const secondToolUse = {
      message: {
        role: "assistant",
        blocks: [{ type: "tool_use", text: "exec_command", toolUseId: "b" }],
      },
      blocks: [{ type: "tool_use", text: "exec_command", toolUseId: "b" }],
      messageIndex: 2,
    };
    const secondResult = {
      message: {
        role: "tool",
        blocks: [{ type: "tool_result", text: "second", toolUseId: "b" }],
      },
      blocks: [{ type: "tool_result", text: "second", toolUseId: "b" }],
      messageIndex: 3,
    };
    const firstResult = {
      message: {
        role: "tool",
        blocks: [{ type: "tool_result", text: "first", toolUseId: "a" }],
      },
      blocks: [{ type: "tool_result", text: "first", toolUseId: "a" }],
      messageIndex: 4,
    };

    const entries = buildVisualWorkDisplayEntries([
      firstToolUse,
      secondToolUse,
      secondResult,
      firstResult,
    ]);

    expect(entries).toHaveLength(3);
    expect(entries[0]?.entry).toBe(firstToolUse);
    expect(entries[0]?.pairedResult).toBe(firstResult);
    expect(entries[1]?.entry).toBe(secondToolUse);
    expect(entries[1]?.pairedResult).toBe(secondResult);
    expect(entries[2]?.entry).toBe(firstResult);
    expect(entries[2]?.pairedToolUse).toBe(firstToolUse);
  });

  it("keeps every lifecycle result on its exact tool use id", () => {
    const toolUse = (id: string, messageIndex: number) => ({
      message: {
        role: "assistant",
        blocks: [{ type: "tool_use", text: "exec_command", toolUseId: id }],
      },
      blocks: [{ type: "tool_use", text: "exec_command", toolUseId: id }],
      messageIndex,
    });
    const toolResult = (text: string, messageIndex: number) => ({
      message: {
        role: "tool",
        blocks: [{ type: "tool_result", text, toolUseId: "a" }],
      },
      blocks: [{ type: "tool_result", text, toolUseId: "a" }],
      messageIndex,
    });
    const firstToolUse = toolUse("a", 1);
    const parallelToolUse = toolUse("b", 2);
    const progressResult = toolResult("still running", 3);
    const finalResult = toolResult("completed", 4);

    const entries = buildVisualWorkDisplayEntries([
      firstToolUse,
      parallelToolUse,
      progressResult,
      finalResult,
    ]);

    const displayedResults = entries.filter(
      (entry) => entry.entry === progressResult || entry.entry === finalResult,
    );
    expect(displayedResults).toHaveLength(2);
    expect(displayedResults.map((entry) => entry.pairedToolUse)).toEqual([
      firstToolUse,
      firstToolUse,
    ]);
    const displayedFirstToolUse = entries.find(
      (entry) => entry.entry === firstToolUse,
    );
    expect(displayedFirstToolUse?.pairedResults).toEqual([
      progressResult,
      finalResult,
    ]);
    expect(displayedFirstToolUse?.pairedResult).toBe(finalResult);
    const displayedParallelToolUse = entries.find(
      (entry) => entry.entry === parallelToolUse,
    );
    expect(displayedParallelToolUse?.pairedResults).toEqual([]);
    expect(displayedParallelToolUse?.pairedResult).toBeUndefined();
  });

  it("does not guess across parallel calls for a delayed ID-less result", () => {
    const firstToolUse = {
      message: { role: "assistant", blocks: [{ type: "tool_use" }] },
      blocks: [{ type: "tool_use" }],
      messageIndex: 1,
    };
    const parallelToolUse = {
      message: { role: "assistant", blocks: [{ type: "tool_use" }] },
      blocks: [{ type: "tool_use" }],
      messageIndex: 2,
    };
    const interveningNote = {
      message: { role: "assistant", blocks: [{ type: "text", text: "work" }] },
      blocks: [{ type: "text", text: "work" }],
      messageIndex: 3,
    };
    const result = {
      message: {
        role: "tool",
        blocks: [{ type: "tool_result", text: "done" }],
      },
      blocks: [{ type: "tool_result", text: "done" }],
      messageIndex: 4,
    };

    const entries = buildVisualWorkDisplayEntries([
      firstToolUse,
      parallelToolUse,
      interveningNote,
      result,
    ]);

    expect(
      entries.find((entry) => entry.entry === result)?.pairedToolUse,
    ).toBeUndefined();
    expect(
      entries.find((entry) => entry.entry === firstToolUse)?.pairedResult,
    ).toBeUndefined();
    expect(
      entries.find((entry) => entry.entry === parallelToolUse)?.pairedResult,
    ).toBeUndefined();
  });

  it("uses running process log reads to show live test counters", () => {
    let outputReads = 0;
    const output = {
      type: "tool_result",
      toolName: "exec_command",
      toolUseId: "test-call",
      get text() {
        outputReads += 1;
        return "Chunk ID: run\nWall time: 52.0000 seconds\nProcess running with session ID 55249\nOriginal token count: 1\nOutput:\nstarting\n";
      },
    };
    const testToolUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "test-call",
            toolInput: { cmd: "npm run test:assets" },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "test-call",
          toolInput: { cmd: "npm run test:assets" },
        },
      ],
      messageIndex: 1,
    };
    const runningResult = {
      message: { role: "tool", blocks: [output] },
      blocks: [output],
      messageIndex: 2,
    };
    const pollUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "write_stdin",
            toolUseId: "poll-call",
            toolInput: { session_id: 55249, chars: "" },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "write_stdin",
          toolUseId: "poll-call",
          toolInput: { session_id: 55249, chars: "" },
        },
      ],
      messageIndex: 3,
    };
    const pollResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            toolUseId: "poll-call",
            text: "Chunk ID: poll\nWall time: 5.0000 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n(pass) loads assets\n(pass) renders thumbnail\nWarnings 1\n",
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolUseId: "poll-call",
          text: "Chunk ID: poll\nWall time: 5.0000 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n(pass) loads assets\n(pass) renders thumbnail\nWarnings 1\n",
        },
      ],
      messageIndex: 4,
    };

    const entries = buildVisualWorkDisplayEntries([
      testToolUse,
      runningResult,
      pollUse,
      pollResult,
    ]);
    const observed = visualObservedProcessOutput(
      pollUse.blocks[0],
      pollResult.blocks[0],
    );
    const owner = visualObservedProcessOwnerToolUseBlock(entries, observed);

    expect(owner).toBe(testToolUse.blocks[0]);
    const firstOutputReads = outputReads;
    expect(visualObservedProcessOwnerToolUseBlock([...entries], observed)).toBe(owner);
    expect(outputReads).toBe(firstOutputReads);
    expect(visualToolTestResultBadges(owner, pollResult.blocks[0])).toEqual([
      { label: "⚠1", tone: "warning", title: "1 warning" },
      {
        label: "✓2",
        tone: "success",
        title: "2 tests passed\n- loads assets\n- renders thumbnail",
      },
    ]);
  });

  it("carries a paired tool use name onto sparse delayed tool results", () => {
    const toolUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "call-1",
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "call-1",
        },
      ],
      messageIndex: 1,
    };
    const interveningNote = {
      message: {
        role: "assistant",
        blocks: [{ type: "text", text: "still checking" }],
      },
      blocks: [{ type: "text", text: "still checking" }],
      messageIndex: 2,
    };
    const toolResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            text: "tests passed",
            toolUseId: "call-1",
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          text: "tests passed",
          toolUseId: "call-1",
        },
      ],
      messageIndex: 3,
    };

    const entries = buildVisualWorkDisplayEntries([
      toolUse,
      interveningNote,
      toolResult,
    ]);

    expect(entries[2]?.entry.blocks[0]).toMatchObject({
      type: "tool_result",
      toolName: "exec_command",
      toolUseId: "call-1",
    });
    expect(entries[2]?.pairedToolUse).toBe(toolUse);
    expect(toolResult.blocks[0]).not.toHaveProperty("toolName");
  });

  it("keeps standalone tool results visible", () => {
    const toolResult = {
      message: {
        role: "tool",
        blocks: [{ type: "tool_result", text: "tests passed" }],
      },
      blocks: [{ type: "tool_result", text: "tests passed" }],
      messageIndex: 2,
    };

    const entries = buildVisualWorkDisplayEntries([toolResult]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.entry).toBe(toolResult);
    expect(entries[0]?.pairedResult).toBeUndefined();
  });

  it("resolves Chrome DevTools click UIDs from the latest preceding snapshot", () => {
    const snapshotUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "take_snapshot",
            toolUseId: "snap-1",
            toolInput: { verbose: false },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "take_snapshot",
          toolUseId: "snap-1",
          toolInput: { verbose: false },
        },
      ],
      messageIndex: 1,
    };
    const snapshotResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            toolName: "take_snapshot",
            toolUseId: "snap-1",
            text: [
              "## Latest page snapshot",
              'uid=3_0 RootWebArea "Demo app"',
              '  uid=3_12 button "Play" description="Start playback"',
              '  uid=3_13 tab "Settings" selectable',
            ].join("\n"),
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolName: "take_snapshot",
          toolUseId: "snap-1",
          text: [
            "## Latest page snapshot",
            'uid=3_0 RootWebArea "Demo app"',
            '  uid=3_12 button "Play" description="Start playback"',
            '  uid=3_13 tab "Settings" selectable',
          ].join("\n"),
        },
      ],
      messageIndex: 2,
    };
    const clickUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "click",
            toolInput: { uid: "3_12", includeSnapshot: true },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "click",
          toolInput: { uid: "3_12", includeSnapshot: true },
        },
      ],
      messageIndex: 3,
    };
    const doubleClickUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "click",
            toolInput: { uid: "3_13", dblClick: true },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "click",
          toolInput: { uid: "3_13", dblClick: true },
        },
      ],
      messageIndex: 4,
    };

    const entries = buildVisualWorkDisplayEntries([
      snapshotUse,
      snapshotResult,
      clickUse,
      doubleClickUse,
    ]);

    const clickBlock = entries[1]?.entry.blocks[0];
    const doubleClickBlock = entries[2]?.entry.blocks[0];
    expect(visualToolPreviewText(clickBlock)).toBe("Click element 3_12");
    expect(visualToolPreviewText(clickBlock, entries[1]?.previewContext)).toBe(
      "Click button Play",
    );
    expect(
      visualToolPreviewText(doubleClickBlock, entries[2]?.previewContext),
    ).toBe("Double-click tab Settings");
  });

  it("resolves agent-browser refs from the latest preceding snapshot", () => {
    const snapshotUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "snap-1",
            toolInput: {
              cmd: "npx --yes agent-browser --session mlsharp snapshot -i",
            },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "snap-1",
          toolInput: {
            cmd: "npx --yes agent-browser --session mlsharp snapshot -i",
          },
        },
      ],
      messageIndex: 1,
    };
    const snapshotResult = {
      message: {
        role: "tool",
        blocks: [
          {
            type: "tool_result",
            toolName: "exec_command",
            toolUseId: "snap-1",
            text: [
              '@e18 [heading] "Upload source files"',
              '@e20 [button] "Select image"',
              '@e21 [input] "Caption"',
            ].join("\n"),
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolName: "exec_command",
          toolUseId: "snap-1",
          text: [
            '@e18 [heading] "Upload source files"',
            '@e20 [button] "Select image"',
            '@e21 [input] "Caption"',
          ].join("\n"),
        },
      ],
      messageIndex: 2,
    };
    const uploadUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolInput: {
              cmd: "npx --yes agent-browser --session mlsharp upload @e20 /Users/jordan/Downloads/06.png",
            },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: {
            cmd: "npx --yes agent-browser --session mlsharp upload @e20 /Users/jordan/Downloads/06.png",
          },
        },
      ],
      messageIndex: 3,
    };
    const fillUse = {
      message: {
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolInput: {
              cmd: "npx --yes agent-browser --session mlsharp fill @e21 hello",
            },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolInput: {
            cmd: "npx --yes agent-browser --session mlsharp fill @e21 hello",
          },
        },
      ],
      messageIndex: 4,
    };

    const entries = buildVisualWorkDisplayEntries([
      snapshotUse,
      snapshotResult,
      uploadUse,
      fillUse,
    ]);

    const uploadBlock = entries[1]?.entry.blocks[0];
    const fillBlock = entries[2]?.entry.blocks[0];
    expect(visualToolPreviewText(uploadBlock, entries[1]?.previewContext)).toBe(
      "Upload 06.png to button Select image",
    );
    expect(visualToolPreviewText(fillBlock, entries[2]?.previewContext)).toBe(
      "Fill browser element input Caption",
    );
  });

  it("classifies marker-only rows for badge rendering", () => {
    const marker = {
      message: {
        role: "system",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
      blocks: [{ type: "marker", text: "[Task complete]" }],
      messageIndex: 2,
    };

    const entries = buildVisualWorkDisplayEntries([marker]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "marker",
      markerKind: "complete",
      markerLabel: "Task complete",
    });
    expect(entries[0]?.entry).toBe(marker);
  });

  it("classifies compaction, warning, retry, and abort markers as distinct badges", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "system",
          blocks: [{ type: "marker", text: "[Context compacted]" }],
        },
        blocks: [{ type: "marker", text: "[Context compacted]" }],
        messageIndex: 4,
      },
      {
        message: {
          role: "system",
          blocks: [{ type: "marker", text: "[Warning: HTTPS fallback]" }],
        },
        blocks: [{ type: "marker", text: "[Warning: HTTPS fallback]" }],
        messageIndex: 5,
      },
      {
        message: {
          role: "system",
          blocks: [{ type: "marker", text: "[Retrying: Reconnecting... 2/5]" }],
        },
        blocks: [{ type: "marker", text: "[Retrying: Reconnecting... 2/5]" }],
        messageIndex: 6,
      },
      {
        message: {
          role: "system",
          blocks: [{ type: "marker", text: "[Turn aborted: interrupted]" }],
        },
        blocks: [{ type: "marker", text: "[Turn aborted: interrupted]" }],
        messageIndex: 7,
      },
    ]);

    expect(entries).toMatchObject([
      {
        kind: "marker",
        markerKind: "compacted",
        markerLabel: "Context compacted",
      },
      {
        kind: "marker",
        markerKind: "warning",
        markerLabel: "Warning: HTTPS fallback",
      },
      {
        kind: "marker",
        markerKind: "warning",
        markerLabel: "Retrying: Reconnecting... 2/5",
      },
      {
        kind: "marker",
        markerKind: "aborted",
        markerLabel: "Turn aborted",
      },
    ]);
  });
});

describe("visualWorkOverview", () => {
  it("counts time-scoped child and descendant usage once, without inherited history or future replay work", () => {
    const own = visualWorkOverview({}, []);
    const usage = (at: string, input = 100) => ({ at, model: "gpt-6.1", usage: { input, cachedInput: 50, cacheWriteInput: 0, output: 10, reasoningOutput: 5, total: input + 10 } });
    const children = new Map([
      ["child", { childIds: ["grandchild", "parent"], segments: [usage("2026-10-16T10:00:00Z"), usage("2026-10-16T10:01:01Z"), usage("2026-10-16T10:02:00Z")] }],
      ["grandchild", { childIds: ["child"], segments: [usage("2026-10-16T10:01:02Z")] }],
    ]);
    const actual = visualWorkWithSubagentUsage(own, { childIds: ["child", "child"], parentId: "parent", usage: children, start: "2026-10-16T10:01:00Z", end: "2026-10-16T10:02:00Z" });
    expect(actual.tokens.total).toBe(120);
    expect(actual.tokens.cachedInput).toBe(100);
    expect(actual.tokens.reasoningOutput).toBe(10);
    expect(actual.usageScope).toMatchObject({ childCount: 2, childTokens: 120, missingIds: [] });
    expect(visualWorkWithSubagentUsage(own, { childIds: ["child"], usage: children, parentId: "parent", start: "2026-10-16T10:01:00Z", through: "2026-10-16T10:01:01Z" }).tokens.total).toBe(60);
    expect(visualWorkWithSubagentUsage(own, { childIds: ["missing"], usage: children, start: "2026-10-16T10:01:00Z" }).usageScope?.missingIds).toEqual(["missing"]);
  });
  it("excludes inherited child checkpoints and prices the child's actual model", () => {
    const own = visualWorkOverview({}, []);
    const segment = { model: "gpt-6-astra", usage: { input: 100, cachedInput: 50, cacheWriteInput: 0, output: 10, reasoningOutput: 5, total: 110 } };
    const usage = new Map([["child", { startedAt: "2026-10-16T10:01:00Z", childIds: [], segments: [
      { ...segment, at: "2026-10-16T10:00:00Z" }, { ...segment, at: "2026-10-16T10:01:01Z" },
    ] }]]);
    const options = { childIds: ["child"], usage, start: "2026-10-16T09:00:00Z" };
    const result = visualWorkWithSubagentUsage(own, options);
    expect(result.tokens.total).toBe(60);
    expect(result.cost.totalUsd).toBeCloseTo(0.00105, 8);
    expect(result.cost.models).toEqual(["gpt-6-astra"]);
    expect(visualWorkWithSubagentUsage(own, { ...options, through: "2026-10-16T10:01:00Z" }).tokens.total).toBe(0);
    expect(visualWorkWithSubagentUsage(own, options).tokens.total).toBe(60);
  });
  it("summarizes a normalized work round without depending on the source", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "read",
              toolInput: {
                cmd: "sed -n '1,40p' packages/ui/src/VisualTranscript.svelte",
                cwd: "/Users/jordan/git/supergit",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "read",
            toolInput: {
              cmd: "sed -n '1,40p' packages/ui/src/VisualTranscript.svelte",
              cwd: "/Users/jordan/git/supergit",
            },
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-08-16T10:00:01.000Z",
          blocks: [
            {
              type: "tool_result",
              toolUseId: "read",
              text: "Chunk ID: read Wall time: 1.0000 seconds Process exited with code 0 Original token count: 120 Output: ok",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolUseId: "read",
            text: "Chunk ID: read Wall time: 1.0000 seconds Process exited with code 0 Original token count: 120 Output: ok",
          },
        ],
        messageIndex: 2,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:03.000Z",
          tokensUsed: 21,
          blocks: [{ type: "text", text: "I found the transcript surface." }],
        },
        blocks: [{ type: "text", text: "I found the transcript surface." }],
        messageIndex: 7,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:05.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "apply_patch",
              toolUseId: "patch",
              toolInput: [
                "*** Begin Patch",
                "*** Update File: packages/ui/src/VisualTranscript.svelte",
                "@@",
                "-  old line",
                "+  new line",
                "+  another line",
                "*** End Patch",
              ].join("\n"),
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "apply_patch",
            toolUseId: "patch",
            toolInput: [
              "*** Begin Patch",
              "*** Update File: packages/ui/src/VisualTranscript.svelte",
              "@@",
              "-  old line",
              "+  new line",
              "+  another line",
              "*** End Patch",
            ].join("\n"),
          },
        ],
        messageIndex: 3,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-08-16T10:00:05.250Z",
          blocks: [
            {
              type: "tool_result",
              toolUseId: "patch",
              text: "Chunk ID: patch Wall time: 0.2500 seconds Process exited with code 0 Original token count: 10 Output: Success",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolUseId: "patch",
            text: "Chunk ID: patch Wall time: 0.2500 seconds Process exited with code 0 Original token count: 10 Output: Success",
          },
        ],
        messageIndex: 4,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:06.000Z",
          tokensUsed: 19,
          blocks: [{ type: "text", text: "The patch is in." }],
        },
        blocks: [{ type: "text", text: "The patch is in." }],
        messageIndex: 8,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:06.500Z",
          tokensUsed: 315,
          blocks: [],
        },
        blocks: [],
        messageIndex: 9,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:07.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "ssh",
              toolInput: {
                cmd: "ssh build-win 'docker ps --format \"{{.Names}}\"'",
                cwd: "/Users/jordan/git/supergit",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "ssh",
            toolInput: {
              cmd: "ssh build-win 'docker ps --format \"{{.Names}}\"'",
              cwd: "/Users/jordan/git/supergit",
            },
          },
        ],
        messageIndex: 5,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-08-16T10:00:08.000Z",
          blocks: [
            {
              type: "tool_result",
              toolUseId: "ssh",
              text: "Chunk ID: ssh Wall time: 1.0000 seconds Process exited with code 0 Original token count: 4 Output: app",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolUseId: "ssh",
            text: "Chunk ID: ssh Wall time: 1.0000 seconds Process exited with code 0 Original token count: 4 Output: app",
          },
        ],
        messageIndex: 6,
      },
    ]);

    const overview = visualWorkOverview(
      {
        kind: "work",
        entries: [],
        startedAt: "2026-08-16T10:00:00.000Z",
        endedAt: "2026-08-16T10:00:10.000Z",
      },
      entries,
    );

    expect(overview.time).toEqual({
      elapsedMs: 10_000,
      toolWaitMs: 2_250,
      agentMs: 7_750,
      toolWaitPercent: 23,
      agentPercent: 77,
    });
    expect(overview.actionCount).toBe(3);
    expect(overview.responseCount).toBe(2);
    expect(overview.tokenCount).toBe(355);
    expect(overview.tokens).toEqual({
      agent: 355,
      tool: 0,
      input: 0,
      cachedInput: 0,
      cacheWriteInput: 0,
      freshInput: 0,
      output: 355,
      reasoningOutput: 0,
      generatedOutput: 355,
      reportedTotal: 355,
      total: 355,
      perSecond: 35.5,
      agentPerSecond: 35.5,
      toolPerSecond: 0,
    });
    expect(
      overview.categories.map(({ category, count }) => [category, count]),
    ).toEqual([
      ["docker", 1],
      ["edit", 1],
      ["read", 1],
    ]);
    expect(
      overview.categories.find(({ category }) => category === "read"),
    ).toEqual({
      category: "read",
      count: 1,
      label: "read",
      iconName: "read",
    });
    expect(overview.changedFiles).toEqual([
      {
        path: "packages/ui/src/VisualTranscript.svelte",
        label: "VisualTranscript.svelte",
        additions: 2,
        deletions: 1,
        diff: [
          "*** Update File: packages/ui/src/VisualTranscript.svelte",
          "@@",
          "-  old line",
          "+  new line",
          "+  another line",
        ].join("\n"),
      },
    ]);
    expect(overview.remoteHosts).toEqual(["build-win"]);
    expect(overview.lines).toContain(
      "Changed 1 file (+2 −1): VisualTranscript.svelte",
    );
    expect(overview.lines).toContain(
      "Ran 3 tools: 1 docker action, 1 edit, 1 read",
    );
    expect(overview.lines).not.toContain("Captured 2 agent responses");
    expect(overview.lines).toContain("Accessed SSH: build-win");
    expect(overview.artifacts).toMatchObject([
      {
        label: "VisualTranscript.svelte",
        action: "changed",
        additions: 2,
        deletions: 1,
        contentTokenCount: 127,
        contentTokenCountEstimated: true,
      },
    ]);
  });

  it("summarizes inline script languages used during a work round", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:02:00.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "python-script",
              toolInput: {
                cmd: "python3 - <<'PY'\nprint('ok')\nPY",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "python-script",
            toolInput: {
              cmd: "python3 - <<'PY'\nprint('ok')\nPY",
            },
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-08-16T10:02:00.200Z",
          blocks: [
            {
              type: "tool_result",
              toolUseId: "python-script",
              text: "Chunk ID: python-script Wall time: 0.2000 seconds Process exited with code 0 Original token count: 1 Output: ok",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolUseId: "python-script",
            text: "Chunk ID: python-script Wall time: 0.2000 seconds Process exited with code 0 Original token count: 1 Output: ok",
          },
        ],
        messageIndex: 2,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:02:01.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "js-script",
              toolInput: {
                cmd: "node -e \"console.log('ok')\"",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "js-script",
            toolInput: {
              cmd: "node -e \"console.log('ok')\"",
            },
          },
        ],
        messageIndex: 3,
      },
    ]);

    const overview = visualWorkOverview(
      {
        kind: "work",
        entries: [],
        startedAt: "2026-08-16T10:02:00.000Z",
        endedAt: "2026-08-16T10:02:02.000Z",
      },
      entries,
    );

    expect(overview.languages).toEqual([
      { label: "JavaScript", count: 1 },
      { label: "Python", count: 1 },
    ]);
  });

  it("can summarize a grouped action span without borrowing the whole turn time", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:05:00.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "read",
              toolInput: {
                cmd: "sed -n '1,40p' packages/ui/src/VisualTranscript.svelte",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "read",
            toolInput: {
              cmd: "sed -n '1,40p' packages/ui/src/VisualTranscript.svelte",
            },
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-08-16T10:05:02.000Z",
          blocks: [
            {
              type: "tool_result",
              toolUseId: "read",
              text: "Exit code: 0\nWall time: 2.0000 seconds\nOutput:\nfirst line\nsecond line",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolUseId: "read",
            text: "Exit code: 0\nWall time: 2.0000 seconds\nOutput:\nfirst line\nsecond line",
          },
        ],
        messageIndex: 2,
      },
    ]);

    const overview = visualWorkOverview(
      {
        kind: "work",
        entries: [],
        startedAt: "2026-08-16T10:00:00.000Z",
        endedAt: "2026-08-16T10:10:00.000Z",
      },
      entries,
      { timeScope: "entries" },
    );

    expect(overview.time.elapsedMs).toBe(2_000);
    expect(overview.time.toolWaitMs).toBe(2_000);
    expect(overview.time.agentPercent).toBe(0);
    expect(overview.artifacts).toMatchObject([
      {
        path: "packages/ui/src/VisualTranscript.svelte",
        previewTitle: "Read VisualTranscript.svelte:1-40",
        preview: "first line\nsecond line",
        contentLineCount: 2,
        contentTokenCount: 6,
        contentTokenCountEstimated: true,
        changes: [
          {
            previewTitle: "Read VisualTranscript.svelte:1-40",
            preview: "first line\nsecond line",
            contentLineCount: 2,
            contentTokenCount: 6,
            contentTokenCountEstimated: true,
          },
        ],
      },
    ]);
  });

  it("allocates compound read output across mentioned files without multiplying it", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "read-two",
              toolInput: { cmd: "cat src/one.ts src/two.ts" },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "read-two",
            toolInput: { cmd: "cat src/one.ts src/two.ts" },
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          blocks: [
            {
              type: "tool_result",
              toolUseId: "read-two",
              text: "Chunk ID: read-two Wall time: 0.1 seconds Process exited with code 0 Original token count: 50 Output: one\ntwo\nthree\nfour",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolUseId: "read-two",
            text: "Chunk ID: read-two Wall time: 0.1 seconds Process exited with code 0 Original token count: 50 Output: one\ntwo\nthree\nfour",
          },
        ],
        messageIndex: 2,
      },
    ]);

    const overview = visualWorkOverview({ kind: "work", entries: [] }, entries);
    expect(overview.artifacts).toHaveLength(2);
    expect(overview.artifacts.map((artifact) => ({
      lines: artifact.contentLineCount,
      linesEstimated: artifact.contentLineCountEstimated,
      tokens: artifact.contentTokenCount,
    }))).toEqual([
      { lines: 2, linesEstimated: true, tokens: 25 },
      { lines: 2, linesEstimated: true, tokens: 25 },
    ]);
  });

  it("keeps accumulated read previews and their individual captures in order", () => {
    const messages = ["first", "first", "second", "third"].flatMap((text, index) => {
      const toolUseId = `read-${index}`;
      return [
        { role: "assistant", blocks: [{ type: "tool_use", toolName: "exec_command", toolUseId,
          toolInput: { cmd: "cat example.txt" } }] },
        { role: "tool", blocks: [{ type: "tool_result", toolUseId, text }] },
      ];
    });
    const entries = messages.map((message, messageIndex) => ({
      message,
      blocks: message.blocks,
      messageIndex,
    }));
    const item = { kind: "work" as const, open: true, entries };
    const overview = visualWorkOverview(item, buildVisibleVisualWorkDisplayEntries(item));
    expect(overview.artifacts).toMatchObject([{
      path: "example.txt",
      preview: "first\nsecond\nthird",
      contentLineCount: 4,
      changes: ["first", "first", "second", "third"].map((preview) => ({ preview })),
    }]);
  });

  it("keeps paths mentioned by non-read commands as references, not reads", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "clone",
              toolInput: {
                cmd: "git clone https://example.test/project.git /tmp/project",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "clone",
            toolInput: {
              cmd: "git clone https://example.test/project.git /tmp/project",
            },
          },
        ],
        messageIndex: 1,
      },
    ]);

    expect(
      visualWorkOverview({ kind: "work", entries: [] }, entries).artifacts,
    ).toMatchObject([
      {
        action: "referenced",
        path: "/tmp/project",
        changes: [{ action: "referenced", path: "/tmp/project" }],
      },
    ]);
  });

  it("marks raw-less file edits for the shared git diff fallback", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "script-write",
              toolInput: {
                cmd: "python3 -c \"from pathlib import Path; Path('src/app.ts').write_text(body)\"",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "script-write",
            toolInput: {
              cmd: "python3 -c \"from pathlib import Path; Path('src/app.ts').write_text(body)\"",
            },
          },
        ],
        messageIndex: 1,
      },
    ]);

    expect(
      visualWorkOverview({ kind: "work", entries: [] }, entries).artifacts,
    ).toEqual([
      expect.objectContaining({
        action: "changed",
        path: "src/app.ts",
        diff: undefined,
        diffKind: "workdir",
      }),
    ]);
  });

  it("summarizes fresh token work without using cached context as the headline", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:02.000Z",
          tokenUsage: {
            input: 120_000,
            cachedInput: 118_000,
            cacheWriteInput: 0,
            output: 500,
            reasoningOutput: 100,
            total: 120_500,
          },
          blocks: [],
        },
        blocks: [],
        messageIndex: 1,
      },
    ]);

    const overview = visualWorkOverview(
      {
        kind: "work",
        entries: [],
        startedAt: "2026-08-16T10:00:00.000Z",
        endedAt: "2026-08-16T10:00:10.000Z",
      },
      entries,
    );

    expect(overview.tokenCount).toBe(2_500);
    expect(overview.tokens).toMatchObject({
      input: 120_000,
      cachedInput: 118_000,
      freshInput: 2_000,
      output: 500,
      reasoningOutput: 100,
      generatedOutput: 500,
      reportedTotal: 120_500,
      total: 2_500,
      perSecond: 50,
    });
  });

  it("preserves ordered transcript change provenance for file artifacts", () => {
    const path = "packages/ui/src/SessionView.svelte";
    const firstDiff = [
      "@@ -1,2 +1,3 @@",
      " one",
      "-two",
      "+three",
      "+four",
      "",
    ].join("\n");
    const secondDiff = ["@@ -8,2 +9,2 @@", "-five", "+six", ""].join("\n");
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "read",
              toolInput: {
                cmd: `sed -n '1,40p' ${path}`,
                cwd: "/Users/jordan/git/supergit",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "read",
            toolInput: {
              cmd: `sed -n '1,40p' ${path}`,
              cwd: "/Users/jordan/git/supergit",
            },
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:01.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "file change",
              toolUseId: "change",
              toolInput: {
                [path]: {
                  type: "update",
                  unified_diff: firstDiff,
                },
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "file change",
            toolUseId: "change",
            toolInput: {
              [path]: {
                type: "update",
                unified_diff: firstDiff,
              },
            },
          },
        ],
        messageIndex: 2,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:02.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "file change",
              toolUseId: "change-again",
              toolInput: {
                [path]: {
                  type: "update",
                  unified_diff: secondDiff,
                },
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "file change",
            toolUseId: "change-again",
            toolInput: {
              [path]: {
                type: "update",
                unified_diff: secondDiff,
              },
            },
          },
        ],
        messageIndex: 3,
      },
    ]);

    const overview = visualWorkOverview(
      {
        kind: "work",
        entries: [],
        startedAt: "2026-08-16T10:00:00.000Z",
        endedAt: "2026-08-16T10:00:02.000Z",
      },
      entries,
    );

    const sessionViewArtifact = overview.artifacts.find(
      (artifact) => artifact.path === path,
    );
    expect(sessionViewArtifact).toMatchObject({
      action: "changed",
      additions: 3,
      deletions: 2,
      diff: [firstDiff.trim(), secondDiff.trim()].join("\n"),
    });
    expect(sessionViewArtifact?.changes).toMatchObject([
      {
        action: "used",
        label: "SessionView.svelte:1-40",
        path,
      },
      {
        action: "changed",
        additions: 2,
        deletions: 1,
        diff: firstDiff.trim(),
      },
      {
        action: "changed",
        additions: 1,
        deletions: 1,
        diff: secondDiff.trim(),
      },
    ]);
    expect(sessionViewArtifact?.changes?.map((change) => change.diff)).toEqual([
      undefined,
      firstDiff.trim(),
      secondDiff.trim(),
    ]);
    expect(
      overview.artifacts.filter((artifact) => artifact.path === path),
    ).toHaveLength(1);
    expect(overview.changedFiles).toEqual([
      {
        path,
        label: "SessionView.svelte",
        additions: 3,
        deletions: 2,
        diff: [firstDiff.trim(), secondDiff.trim()].join("\n"),
      },
    ]);
  });

  it("keeps every live work entry so agent notes stay visible between action summaries", () => {
    const entries = Array.from({ length: 8 }, (_, index) => ({
      kind: "entry" as const,
      entry: {
        message: {
          role: "assistant",
          timestamp: `2026-08-16T10:00:0${index}.000Z`,
          blocks:
            index === 3 || index === 6
              ? [{ type: "text", text: `agent note ${index}` }]
              : [{ type: "thinking", text: `step ${index}` }],
        },
        blocks:
          index === 3 || index === 6
            ? [{ type: "text", text: `agent note ${index}` }]
            : [{ type: "thinking", text: `step ${index}` }],
        messageIndex: index,
      },
    }));

    expect(
      visualWorkDetailEntries(
        { kind: "work", entries: [], open: true },
        entries,
        { full: false },
      ).map((entry) => entry.entry.messageIndex),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    expect(
      visualWorkDetailEntries(
        { kind: "work", entries: [], open: true },
        entries,
        { full: true },
      ).map((entry) => entry.entry.messageIndex),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("groups every action span around agent notes for collapsed in-between summaries", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [{ type: "thinking", text: "planning" }],
        },
        blocks: [{ type: "thinking", text: "planning" }],
        messageIndex: 1,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:01.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "search",
              toolInput: { cmd: "rg -n summary packages/ui/src" },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "search",
            toolInput: { cmd: "rg -n summary packages/ui/src" },
          },
        ],
        messageIndex: 2,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:02.000Z",
          blocks: [{ type: "text", text: "I found the target." }],
        },
        blocks: [{ type: "text", text: "I found the target." }],
        messageIndex: 3,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:03.000Z",
          blocks: [{ type: "thinking", text: "patching" }],
        },
        blocks: [{ type: "thinking", text: "patching" }],
        messageIndex: 4,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:04.000Z",
          blocks: [{ type: "text", text: "Patch is in." }],
        },
        blocks: [{ type: "text", text: "Patch is in." }],
        messageIndex: 5,
      },
    ]);

    expect(
      visualWorkDetailGroups(entries).map((group) => [
        group.kind,
        group.entries.map((entry) => entry.entry.messageIndex),
      ]),
    ).toEqual([
      ["actions", [1, 2]],
      ["response", [3]],
      ["actions", [4]],
      ["response", [5]],
    ]);
  });

  it("counts thinking entries in the work overview summary", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [{ type: "thinking", text: "verifying insertion counts" }],
        },
        blocks: [{ type: "thinking", text: "verifying insertion counts" }],
        messageIndex: 1,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:01.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "stage",
              toolInput: {
                cmd: "git add packages/ui/src/VisualTranscript.svelte",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "stage",
            toolInput: {
              cmd: "git add packages/ui/src/VisualTranscript.svelte",
            },
          },
        ],
        messageIndex: 2,
      },
    ]);

    const overview = visualWorkOverview(
      { kind: "work", entries: [], open: true },
      entries,
    );

    expect(overview.categories).toContainEqual({
      category: "thinking",
      count: 1,
      iconName: "thinking",
      label: "thinking",
    });
    expect(overview.lines).toContain("Ran 1 tool: 1 git check");
    expect(overview.lines.some((line) => line.includes("thinking"))).toBe(
      false,
    );
  });

  it("does not summarize thinking entries as tools", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [{ type: "thinking", text: "verifying insertion counts" }],
        },
        blocks: [{ type: "thinking", text: "verifying insertion counts" }],
        messageIndex: 1,
      },
    ]);

    const overview = visualWorkOverview(
      { kind: "work", entries: [], open: true },
      entries,
    );

    expect(overview.categories).toContainEqual({
      category: "thinking",
      count: 1,
      iconName: "thinking",
      label: "thinking",
    });
    expect(overview.lines.some((line) => line.startsWith("Ran "))).toBe(false);
  });

  it("groups tool runs between agent responses for collapsible detail", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [{ type: "thinking", text: "planning" }],
        },
        blocks: [{ type: "thinking", text: "planning" }],
        messageIndex: 1,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:01.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "search",
              toolInput: { cmd: "rg -n summary packages/ui/src" },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "search",
            toolInput: { cmd: "rg -n summary packages/ui/src" },
          },
        ],
        messageIndex: 2,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:02.000Z",
          blocks: [{ type: "text", text: "I found the target." }],
        },
        blocks: [{ type: "text", text: "I found the target." }],
        messageIndex: 3,
      },
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:03.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "apply_patch",
              toolUseId: "patch",
              toolInput:
                "*** Begin Patch\n*** Update File: packages/ui/src/VisualTranscript.svelte\n@@\n-old\n+new\n*** End Patch",
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "apply_patch",
            toolUseId: "patch",
            toolInput:
              "*** Begin Patch\n*** Update File: packages/ui/src/VisualTranscript.svelte\n@@\n-old\n+new\n*** End Patch",
          },
        ],
        messageIndex: 4,
      },
      {
        message: {
          role: "system",
          timestamp: "2026-08-16T10:00:04.000Z",
          blocks: [{ type: "marker", text: "[Codex task complete]" }],
        },
        blocks: [{ type: "marker", text: "[Codex task complete]" }],
        messageIndex: 5,
      },
    ]);

    const groups = visualWorkDetailGroups(entries);
    expect(groups.map((group) => [group.kind, group.entries.length])).toEqual([
      ["actions", 2],
      ["response", 1],
      ["actions", 2],
    ]);
    expect(groups[0]?.id).toBe("actions:1");
    expect(groups[1]?.id).toBe("response:3");
    expect(groups[2]?.id).toBe("actions:4");
  });

  it("retains a live action group's identity as more actions arrive", () => {
    const entries = [0, 1, 2].map((messageIndex) => {
      const blocks = [
        { type: "thinking" as const, text: `Planning action ${messageIndex}` },
      ];
      return {
        kind: "entry" as const,
        entry: {
          message: { role: "assistant" as const, blocks },
          blocks,
          messageIndex,
        },
      };
    });
    const initial = visualWorkDetailGroups(entries.slice(0, 1));
    const growing = visualWorkDetailGroups(entries);
    expect(growing[0]?.id).toBe(initial[0]?.id);
    expect(growing[0]?.entries).toEqual(entries);
  });

  it("auto-opens only the latest live action group", () => {
    const groups = [
      { id: "actions:1:2", kind: "actions" as const, entries: [] },
      { id: "response:3", kind: "response" as const, entries: [] },
      { id: "actions:4:5", kind: "actions" as const, entries: [] },
    ];

    expect(visualWorkAutoOpenActionGroupId(groups, true)).toBe("actions:4:5");
    expect(visualWorkAutoOpenActionGroupId(groups, false)).toBeUndefined();
  });

  it("keeps steering exchanges outside collapsible action groups", () => {
    const entries = buildVisualWorkDisplayEntries([
      msg("assistant", "Before steering"),
      { ...msg("user", "Please adjust this"), intent: "steer" as const },
      msg("assistant", "I will adjust it"),
      { role: "assistant", blocks: [{ type: "thinking", text: "Continuing" }] },
    ].map((message, messageIndex) => ({ message, blocks: message.blocks, messageIndex })));
    const groups = visualWorkDetailGroups(entries);
    expect(groups.map(group => group.kind)).toEqual(["response", "user", "response", "actions"]);
    expect(groups[1]?.entries[0]?.entry.message.role).toBe("user");
    expect(visualWorkAutoOpenActionGroupId(groups, true)).toBe(groups[3]?.id);
  });

  it("reuses completed group summaries across streaming snapshots but invalidates changed results and costs", () => {
    const start = "2026-10-14T10:00:00Z";
    const tool = { role: "assistant", timestamp: start, blocks: [{ type: "tool_use", toolUseId: "id", toolName: "exec_command" }] };
    const action = { message: tool, blocks: tool.blocks, messageIndex: 0 };
    const result = (second: number) => {
      const blocks = [{ type: "tool_result", toolUseId: "id", text: "ok" }];
      return { message: { role: "tool", timestamp: `2026-10-14T10:00:0${second}Z`, blocks }, blocks, messageIndex: 1 };
    };
    const round = { open: true, startedAt: start };
    const read = (seconds: number, pairedResult?: ReturnType<typeof result>, model = "a") =>
      visualWorkOverview(round, [{ kind: "entry", entry: action, pairedResult }], {
        timeScope: "entries", now: Date.parse(start) + seconds * 1000, model, fileEdits: new Map(),
      });
    expect(read(1).time.toolWaitMs).toBe(1000);
    expect(read(2).time.toolWaitMs).toBe(2000);
    const finished = result(3);
    const summary = read(4, finished);
    expect(summary.time.toolWaitMs).toBe(3000);
    expect(read(5, finished)).toBe(summary);
    expect(read(6, finished, "b")).not.toBe(summary);
    expect(read(7, result(4)).time.toolWaitMs).toBe(4000);
    expect(read(8).time.toolWaitMs).toBe(8000);
  });

  it("reuses unchanged work projections while live clocks advance", () => {
    const item = { kind: "work" as const, open: true, startedAt: "2026-10-14T10:00:00Z",
      entries: [{ message: msg("assistant", "Working"), blocks: [{ type: "text", text: "Working" }], messageIndex: 0 }] };
    const entries = buildVisibleVisualWorkDisplayEntries(item);
    expect(buildVisibleVisualWorkDisplayEntries(item)).toBe(entries);
    const detail = visualWorkDetailEntries(item, entries, { full: false });
    expect(visualWorkDetailEntries(item, entries, { full: false })).toBe(detail);
    expect(visualWorkDetailGroups(detail, entries)).toBe(visualWorkDetailGroups(detail, entries));
    const first = visualWorkOverview(item, entries, { now: "2026-10-14T10:00:01Z" });
    const later = visualWorkOverview(item, entries, { now: "2026-10-14T10:00:03Z" });
    expect(later.time.elapsedMs).toBe(3000);
    expect(later.artifacts).toBe(first.artifacts);
    expect(later.categories).toBe(first.categories);
    const updated = { ...item, entries: [...item.entries, { message: msg("assistant", "New output"),
      blocks: [{ type: "text", text: "New output" }], messageIndex: 1 }] };
    const changedEntries = buildVisibleVisualWorkDisplayEntries(updated);
    expect(changedEntries).not.toBe(entries);
    expect(visualWorkOverview(updated, changedEntries).responseCount).toBe(2);
    const accounted = buildVisualWorkDisplayEntries([{ message: { ...msg("assistant", "Measured"),
      tokenUsage: { input: 100, cachedInput: 50, cacheWriteInput: 0, output: 10, reasoningOutput: 0, total: 110 } },
      blocks: [{ type: "text", text: "Measured" }], messageIndex: 0 }]);
    const quick = visualWorkOverview(item, accounted, { now: "2026-10-14T10:00:01Z" });
    const slow = visualWorkOverview(item, accounted, { now: "2026-10-14T10:00:02Z" });
    expect(quick.tokens.perSecond).toBe(10);
    expect(slow.tokens.perSecond).toBe(5);
    expect(slow.tokens.total).toBe(60);
    expect(visualWorkOverview(item, accounted, { model: "gpt-6-astra" }).cost).not.toBe(slow.cost);
  });

  it("reuses command analysis when an unrelated response updates the work overview", () => {
    let wrappedReads = 0;
    const calls = {
      type: "tool_use" as const,
      toolName: "exec_command",
      toolInvocations: [{
        toolName: "exec_command",
        get toolInput() {
          wrappedReads += 1;
          return { cmd: "cat example.txt" };
        },
      }],
    };
    const standalone = {
      type: "tool_use" as const,
      toolName: "exec_command",
      toolInput: { cmd: "cp original.txt copied.txt" },
    };
    const messages = [
      { role: "assistant", blocks: [calls] },
      { role: "assistant", blocks: [standalone] },
      msg("assistant", "Continuing"),
    ];
    const entries = messages.map((message, messageIndex) => ({
      message,
      blocks: message.blocks,
      messageIndex,
    }));
    const item = { kind: "work" as const, open: true, entries: entries.slice(0, 2) };
    const first = visualWorkOverview(item, buildVisibleVisualWorkDisplayEntries(item));
    expect(wrappedReads).toBe(1);
    const updated = { ...item, entries };
    const next = visualWorkOverview(updated, buildVisibleVisualWorkDisplayEntries(updated));
    expect(next.categories.map(({ category }) => category)).toContain("read");
    expect(next.artifacts.map(({ path }) => path)).toContain("copied.txt");
    expect(next.artifacts).toEqual(first.artifacts);
    expect(next.responseCount).toBe(1);
    expect(wrappedReads).toBe(1);
    expect(visualFileEditSummaryForBlock(standalone)).toBe(visualFileEditSummaryForBlock(standalone));
    expect(visualFileEditSummaryForBlock({ ...standalone, toolInput: { cmd: "pwd" } })).toBeUndefined();
  });

  for (const toolName of [undefined, "exec_command"]) {
    it(`reuses completed command output on later updates (${toolName ?? "inferred tool name"})`, () => {
      let outputReads = 0;
      const output = `Exit code: 0\nWall time: 1 second\nOutput:\n${"completed check\n".repeat(8000)}Saved /tmp/probe.json`;
      const tool = {
        type: "tool_use" as const,
        toolName: "exec_command",
        toolUseId: "checks",
        toolInput: { cmd: "npm test" },
      };
      const result = {
        type: "tool_result" as const,
        toolUseId: "checks",
        toolName,
        get text() {
          outputReads += 1;
          return output;
        },
      };
      const messages = [
        { role: "assistant", timestamp: "2026-10-14T10:00:00Z", blocks: [tool] },
        { role: "tool", timestamp: "2026-10-14T10:00:01Z", blocks: [result] },
      ];
      const entries = messages.map((message, messageIndex) => ({
        message,
        blocks: message.blocks,
        messageIndex,
      }));
      const item = { kind: "work" as const, open: true, entries };
      const display = buildVisibleVisualWorkDisplayEntries(item);
      const first = visualWorkOverview(item, display, {
        now: "2026-10-14T10:00:02Z",
      });
      expect(
        first.artifacts.some((artifact) => artifact.path === "/tmp/probe.json"),
      ).toBe(true);
      expect(first.time.toolWaitMs).toBe(1000);
      const initialReads = outputReads;
      const later = visualWorkOverview(item, display, {
        now: "2026-10-14T10:00:04Z",
      });
      expect(later.time.elapsedMs).toBe(4000);
      expect(later.time.toolWaitPercent).toBe(25);
      const response = {
        ...msg("assistant", "Checks passed"),
        timestamp: "2026-10-14T10:00:04Z",
      };
      const updated = {
        ...item,
        entries: [
          ...entries,
          { message: response, blocks: response.blocks, messageIndex: 2 },
        ],
      };
      const current = visualWorkOverview(
        updated,
        buildVisibleVisualWorkDisplayEntries(updated),
        { now: "2026-10-14T10:00:04Z" },
      );
      expect(current.responseCount).toBe(1);
      expect(current.artifacts).toEqual(first.artifacts);
      expect(outputReads).toBe(initialReads);

      const replacement = {
        ...result,
        text: "Exit code: 0\nWall time: 2 seconds\nOutput:\nSaved /tmp/new.json",
      };
      const nextResult = { ...messages[1]!, blocks: [replacement] };
      const revised = {
        ...item,
        entries: [
          entries[0]!,
          { message: nextResult, blocks: nextResult.blocks, messageIndex: 1 },
        ],
      };
      const refreshed = visualWorkOverview(
        revised,
        buildVisibleVisualWorkDisplayEntries(revised),
        { now: "2026-10-14T10:00:04Z" },
      );
      expect(refreshed.time.toolWaitMs).toBe(2000);
      expect(refreshed.artifacts.map((artifact) => artifact.path)).toEqual([
        "/tmp/new.json",
      ]);
    });
  }

  it("keeps git refspecs in the artifact map without treating them as files", () => {
    const ref = "refs/heads/materialx/nodegraph-implementations:refs/remotes/needle/materialx/nodegraph-implementations";
    const blocks = [{ type: "tool_use" as const, toolName: "exec_command", toolUseId: "fetch-refs", toolInput: { cmd: `git fetch needle +${ref} && cat refs/heads/notes` } }];
    const entries = buildVisualWorkDisplayEntries([{ message: { role: "assistant", blocks }, blocks, messageIndex: 0 }]);
    const overview = visualWorkOverview({ kind: "work", entries: [] }, entries);
    expect(overview.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "git", label: "materialx/nodegraph-implementations → needle/materialx/nodegraph-implementations", title: `fetch needle +${ref}` }),
      expect.objectContaining({ kind: "file", path: "refs/heads/notes" }),
    ]));
    expect(overview.artifacts.filter((artifact) => artifact.kind === "file").map((artifact) => artifact.path)).toEqual(["refs/heads/notes"]);
    const git = overview.artifacts.find((artifact) => artifact.kind === "git")!;
    expect(git.path).toBeUndefined();
    expect(git.contentTokenCount).toBeUndefined();
    expect(git.contentLineCount).toBeUndefined();
    expect(overview.changedFiles).toHaveLength(0);
  });

  it("preserves remote, force and exclusion details for Git refs through nested shells", () => {
    const result = nicifyCommand("bash -lc 'git fetch --no-tags needle +refs/heads/main:refs/remotes/needle/main ^refs/heads/private/*'");
    expect(result.parts.filter((part) => part.kind === "git-ref")).toEqual([
      { kind: "git-ref", text: "main → needle/main", ref: "+refs/heads/main:refs/remotes/needle/main", operation: "fetch", remote: "needle" },
      { kind: "git-ref", text: "exclude private/*", ref: "^refs/heads/private/*", operation: "fetch", remote: "needle" },
    ]);
    expect(result.parts.some((part) => part.kind === "path")).toBe(false);
    expect(nicifyCommand("git push origin :refs/heads/old").parts).toContainEqual({ kind: "git-ref", text: "(delete) → old", ref: ":refs/heads/old", operation: "push", remote: "origin" });
    expect(nicifyCommand("git pull origin main").parts).toContainEqual({ kind: "git-ref", text: "main", ref: "main", operation: "pull", remote: "origin" });
  });

  it("keeps shell syntax fragments out of overview artifacts", () => {
    const cmd = [
      "sed -n '1,90p' src/conversionFamilies.ts",
      "&&",
      'rg -n "needle-engine-usdc|geometryBackend" src/routes/+page.svelte',
      "|",
      "head",
    ].join(" ");
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-08-16T10:00:00.000Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "mixed-read",
              toolInput: { cmd },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "mixed-read",
            toolInput: { cmd },
          },
        ],
        messageIndex: 1,
      },
    ]);

    const overview = visualWorkOverview(
      {
        kind: "work",
        entries: [],
        startedAt: "2026-08-16T10:00:00.000Z",
        endedAt: "2026-08-16T10:00:01.000Z",
      },
      entries,
    );

    expect(overview.artifacts.map((artifact) => artifact.label)).toEqual([
      "conversionFamilies.ts:1-90",
      "routes/+page.svelte",
    ]);
  });

  it("distinguishes streams and unresolved shell paths from concrete files", () => {
    for (const path of ["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/fd/3", "/dev/zero", "/dev/urandom", "/proc/self/fd/1", "/dev/tcp/localhost/80", "NUL", "NUL:"]) {
      expect(visualArtifactPathKind(path)).toBe("stream");
    }
    for (const path of ["/proc/self/status", "/dev/shm/report.txt", "dev/fixtures.txt", "dev0.txt", "C:\\work\\report.txt"]) {
      expect(visualArtifactPathKind(path)).toBe("file");
    }
    expect(visualArtifactPathKind("https://example.com/repo.git")).toBe("url");
    expect(visualArtifactPathKind("$S/run.log")).toBe("symbolic");
    const cmd = "cat /dev/null /dev/stdin /dev/fd/3 /dev/zero /proc/self/status /dev/shm/report.txt dev/fixtures.txt $S/run.log; curl -o /dev/null https://example.com";
    const blocks = [{ type: "tool_use" as const, toolName: "exec_command", toolUseId: "targets", toolInput: { cmd } }];
    const entries = buildVisualWorkDisplayEntries([{ message: { role: "assistant", blocks }, blocks, messageIndex: 0 }]);
    const artifacts = visualWorkOverview({ kind: "work", entries: [] }, entries).artifacts;
    expect(artifacts.filter((artifact) => artifact.kind === "file").map((artifact) => artifact.path)).toEqual(["/proc/self/status", "/dev/shm/report.txt", "dev/fixtures.txt"]);
    expect(artifacts).toContainEqual(expect.objectContaining({ kind: "symbolic", label: "$S/run.log" }));
    expect(artifacts.find((artifact) => artifact.kind === "symbolic")?.path).toBeUndefined();
    expect(nicifyCommand("cat /dev/null").parts).toEqual([{ kind: "text", text: "Read " }, { kind: "text", text: "/dev/null" }]);
    expect(visualFileEditSummaryForBlock({ type: "tool_use", toolName: "exec_command", toolInput: { cmd: "printf x > /dev/zero; printf x > /dev/stdin; printf x > /proc/self/fd/1" } })).toBeUndefined();
  });

  it("keeps Git identities and config values out of file artifacts while retaining explicit diff paths", () => {
    const cmd = "git ls-remote origin refs/heads/main; git merge feature/materialx; git rebase needle/main; git config remote.origin.url https://example.com/repo.git; git diff refs/archive/before HEAD -- src/app.ts";
    const blocks = [{ type: "tool_use" as const, toolName: "exec_command", toolUseId: "git-targets", toolInput: { cmd } }];
    const entries = buildVisualWorkDisplayEntries([{ message: { role: "assistant", blocks }, blocks, messageIndex: 0 }]);
    const artifacts = visualWorkOverview({ kind: "work", entries: [] }, entries).artifacts;
    expect(artifacts.filter((artifact) => artifact.kind === "file").map((artifact) => artifact.path)).toEqual(["src/app.ts"]);
    expect(artifacts.filter((artifact) => artifact.kind === "git").map((artifact) => artifact.title)).toEqual(expect.arrayContaining(["ls-remote origin refs/heads/main", "merge feature/materialx", "rebase needle/main", "diff refs/archive/before", "diff HEAD"]));
    expect(nicifyCommand("git diff ../src/app.ts").parts).toContainEqual(expect.objectContaining({ kind: "path", path: "../src/app.ts" }));
    expect(nicifyCommand("git diff -- refs/heads/main").parts).toContainEqual(expect.objectContaining({ kind: "path", path: "refs/heads/main" }));
  });

  it("tracks binary script arguments and files explicitly saved by command output", () => {
    const toolUse = {
      message: {
        role: "assistant",
        timestamp: "2026-09-29T18:23:49.872Z",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "generate-glb",
            toolInput: {
              cmd: "node experiments/unimate-webgpu/run-sample-three.mjs '/Users/jordan/Downloads/AI_Sample_optimized_rigged (2).glb' experiments/unimate-webgpu/output/AI_Sample_unimate_v2_three_objaverse_heun12.glb objaverse heun 12 10",
              workdir: "/private/tmp/mixer-unimate",
            },
          },
        ],
      },
      blocks: [
        {
          type: "tool_use",
          toolName: "exec_command",
          toolUseId: "generate-glb",
          toolInput: {
            cmd: "node experiments/unimate-webgpu/run-sample-three.mjs '/Users/jordan/Downloads/AI_Sample_optimized_rigged (2).glb' experiments/unimate-webgpu/output/AI_Sample_unimate_v2_three_objaverse_heun12.glb objaverse heun 12 10",
            workdir: "/private/tmp/mixer-unimate",
          },
        },
      ],
      messageIndex: 1,
    };
    const toolResult = {
      message: {
        role: "tool",
        timestamp: "2026-09-29T18:26:54.301Z",
        blocks: [
          {
            type: "tool_result",
            toolUseId: "generate-glb",
            text: "Saved /private/tmp/mixer-unimate/experiments/unimate-webgpu/output/AI_Sample_unimate_v2_three_objaverse_heun12.glb",
          },
        ],
      },
      blocks: [
        {
          type: "tool_result",
          toolUseId: "generate-glb",
          text: "Saved /private/tmp/mixer-unimate/experiments/unimate-webgpu/output/AI_Sample_unimate_v2_three_objaverse_heun12.glb",
        },
      ],
      messageIndex: 2,
    };
    const entries = buildVisualWorkDisplayEntries([toolUse, toolResult]);

    const overview = visualWorkOverview({ kind: "work", entries: [] }, entries);

    expect(overview.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "/Users/jordan/Downloads/AI_Sample_optimized_rigged (2).glb",
          action: "referenced",
        }),
        expect.objectContaining({
          path: "/private/tmp/mixer-unimate/experiments/unimate-webgpu/output/AI_Sample_unimate_v2_three_objaverse_heun12.glb",
          action: "produced",
        }),
      ]),
    );
  });

  it("tracks viewed images from paired tool-result media as reads", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          timestamp: "2026-09-29T18:27:18.390Z",
          blocks: [
            {
              type: "tool_use",
              toolName: "view_image",
              toolUseId: "view-previews",
              toolInput: "{path:p}",
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "view_image",
            toolUseId: "view-previews",
            toolInput: "{path:p}",
          },
        ],
        messageIndex: 1,
      },
      {
        message: {
          role: "tool",
          timestamp: "2026-09-29T18:27:18.557Z",
          blocks: [
            {
              type: "tool_result",
              toolName: "view_image",
              toolUseId: "view-previews",
              text: "/tmp/previews/walking-0.7.png",
            },
            {
              type: "media",
              mediaKind: "image",
              path: "/tmp/previews/walking-0.7.png",
              title: "walking-0.7.png",
              toolName: "view_image",
              toolUseId: "view-previews",
            },
          ],
        },
        blocks: [
          {
            type: "tool_result",
            toolName: "view_image",
            toolUseId: "view-previews",
            text: "/tmp/previews/walking-0.7.png",
          },
          {
            type: "media",
            mediaKind: "image",
            path: "/tmp/previews/walking-0.7.png",
            title: "walking-0.7.png",
            toolName: "view_image",
            toolUseId: "view-previews",
          },
        ],
        messageIndex: 2,
      },
    ]);

    const overview = visualWorkOverview({ kind: "work", entries: [] }, entries);

    expect(overview.artifacts).toContainEqual(
      expect.objectContaining({
        kind: "image",
        action: "used",
        path: "/tmp/previews/walking-0.7.png",
      }),
    );
  });

  it("distinguishes image inputs from image outputs in artifacts", () => {
    const entries = buildVisualWorkDisplayEntries([
      {
        message: {
          role: "assistant",
          blocks: [
            {
              type: "tool_use",
              toolName: "exec_command",
              toolUseId: "convert-image",
              toolInput: {
                cmd: "magick /tmp/source.png -resize 256x256 /tmp/output.webp",
              },
            },
          ],
        },
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolUseId: "convert-image",
            toolInput: {
              cmd: "magick /tmp/source.png -resize 256x256 /tmp/output.webp",
            },
          },
        ],
        messageIndex: 1,
      },
    ]);

    const overview = visualWorkOverview({ kind: "work", entries: [] }, entries);

    expect(overview.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "image",
          action: "used",
          path: "/tmp/source.png",
        }),
        expect.objectContaining({
          kind: "image",
          action: "produced",
          path: "/tmp/output.webp",
        }),
      ]),
    );
  });
});

describe("visualFileEditSummaryForBlock", () => {
  it("uses a direct file preview for one edit and a tree preview for several", () => {
    const single = {
      title: "Edited pin-ik-unified.ts",
      files: [
        {
          path: "src/pin-ik-unified.ts",
          action: "edited" as const,
          raw: "@@\n-old\n+new",
        },
      ],
    };
    expect(visualFileEditPreview(single)).toEqual({
      kind: "file",
      file: single.files[0],
    });

    const multiple = {
      title: "Edited 2 files",
      files: [
        ...single.files,
        { path: "src/rig.ts", action: "edited" as const, raw: "@@\n+x" },
      ],
    };
    expect(visualFileEditPreview(multiple)).toEqual({
      kind: "tree",
      summary: multiple,
    });
    expect(
      visualFileEditPreview({ title: "Edited files", files: [] }),
    ).toBeUndefined();
  });

  it("totals file edit stats for compact edit rows", () => {
    expect(
      visualFileEditCountBadge({
        title: "Edited 2 files",
        files: [
          { path: "src/App.svelte", action: "edited" },
          { path: "src/routes/+page.svelte", action: "edited" },
        ],
      }),
    ).toEqual({
      label: "2 files",
      tone: "neutral",
      title: "2 files edited",
    });
    expect(
      visualFileEditCountBadge({
        title: "Edited App.svelte",
        files: [{ path: "src/App.svelte", action: "edited" }],
      }),
    ).toBeUndefined();

    expect(
      visualFileEditTotals({
        title: "Edited authz.test.ts",
        files: [
          {
            path: "authz.test.ts",
            action: "edited",
            additions: 21,
            deletions: 0,
          },
        ],
      }),
    ).toEqual({ additions: 21, deletions: 0 });

    expect(
      visualFileEditTotals({
        title: "Edited generated.ts",
        files: [{ path: "generated.ts", action: "edited" }],
      }),
    ).toEqual({});
  });

  it("summarizes Codex apply_patch input into edited files with line counts", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "apply_patch",
        toolInput: [
          "*** Begin Patch",
          "*** Update File: packages/ui/src/SessionView.svelte",
          "@@",
          "-  old line",
          "+  new line",
          "+  another line",
          "*** Update File: packages/ui/src/codex-event-stream.ts",
          "@@",
          "+export function reconnect() {}",
          "*** End Patch",
        ].join("\n"),
      }),
    ).toEqual({
      title: "Edited 2 files",
      files: [
        {
          path: "packages/ui/src/SessionView.svelte",
          action: "edited",
          additions: 2,
          deletions: 1,
          raw: [
            "*** Update File: packages/ui/src/SessionView.svelte",
            "@@",
            "-  old line",
            "+  new line",
            "+  another line",
          ].join("\n"),
          writtenTokenCountEstimate: 7,
        },
        {
          path: "packages/ui/src/codex-event-stream.ts",
          action: "edited",
          additions: 1,
          deletions: 0,
          raw: [
            "*** Update File: packages/ui/src/codex-event-stream.ts",
            "@@",
            "+export function reconnect() {}",
          ].join("\n"),
          writtenTokenCountEstimate: 8,
        },
      ],
    });
  });

  it("summarizes Codex app-server file change arrays", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "file change",
        toolInput: {
          changes: [
            { path: "src/App.svelte", action: "modify" },
            { path: "src/new.ts", action: "add" },
          ],
        },
      }),
    ).toEqual({
      title: "Edited 2 files",
      files: [
        { path: "src/App.svelte", action: "edited" },
        { path: "src/new.ts", action: "added" },
      ],
    });
  });

  it("summarizes direct live file-change arrays", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "file change",
        toolInput: [
          {
            path: "src/App.svelte",
            action: "modify",
            unified_diff: "@@\n-old\n+new\n+extra\n",
          },
        ],
      }),
    ).toEqual({
      title: "Edited App.svelte",
      files: [
        {
          path: "src/App.svelte",
          action: "edited",
          additions: 2,
          deletions: 1,
          raw: "@@\n-old\n+new\n+extra\n",
          writtenTokenCountEstimate: 3,
        },
      ],
    });
  });

  it("counts write-style file change content as added lines", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "file change",
        toolInput: [
          {
            path: "parse-roadmap.js",
            action: "write",
            content: [
              "const IMAGE_EXTENSIONS = new Set(['png']);",
              "const VIDEO_EXTENSIONS = new Set(['mp4']);",
              "",
            ].join("\n"),
          },
        ],
      }),
    ).toEqual({
      title: "Added parse-roadmap.js",
      files: [
        {
          path: "parse-roadmap.js",
          action: "added",
          additions: 2,
          deletions: 0,
          raw: [
            "@@ -0,0 +1,2 @@",
            "+const IMAGE_EXTENSIONS = new Set(['png']);",
            "+const VIDEO_EXTENSIONS = new Set(['mp4']);",
          ].join("\n"),
          writtenTokenCountEstimate: 22,
        },
      ],
    });
  });

  it("keeps deleted file content as a full red diff", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "file change",
        toolInput: {
          changes: {
            "src/obsolete.ts": {
              type: "delete",
              content: "export const obsolete = true;\nsecond();\n",
            },
          },
        },
      }),
    ).toEqual({
      title: "Deleted obsolete.ts",
      files: [
        {
          path: "src/obsolete.ts",
          action: "deleted",
          additions: 0,
          deletions: 2,
          raw: [
            "@@ -1,2 +0,0 @@",
            "-export const obsolete = true;",
            "-second();",
          ].join("\n"),
        },
      ],
    });
  });

  it("summarizes keyed Codex patch_apply_end changes with line counts", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "file change",
        toolInput: {
          changes: {
            "/repo/deploy/registry.env.template": {
              type: "update",
              unified_diff: [
                "@@ -11 +11,2 @@",
                " SAMPLER_LOGTO_BOOTSTRAP_IMAGE=latest",
                "+SAMPLER_DOCKER_FLAVOR=remote",
                "",
              ].join("\n"),
            },
          },
        },
      }),
    ).toEqual({
      title: "Edited registry.env.template",
      files: [
        {
          path: "/repo/deploy/registry.env.template",
          action: "edited",
          additions: 1,
          deletions: 0,
          raw: "@@ -11 +11,2 @@\n SAMPLER_LOGTO_BOOTSTRAP_IMAGE=latest\n+SAMPLER_DOCKER_FLAVOR=remote\n",
          writtenTokenCountEstimate: 7,
        },
      ],
    });
  });

  it("summarizes direct keyed Codex file changes with raw diffs", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "file change",
        toolInput: {
          "packages/ui/src/SessionView.svelte": {
            type: "update",
            unified_diff: [
              "@@ -1,2 +1,3 @@",
              " one",
              "-two",
              "+three",
              "+four",
              "",
            ].join("\n"),
          },
        },
      }),
    ).toEqual({
      title: "Edited SessionView.svelte",
      files: [
        {
          path: "packages/ui/src/SessionView.svelte",
          action: "edited",
          additions: 2,
          deletions: 1,
          raw: "@@ -1,2 +1,3 @@\n one\n-two\n+three\n+four\n",
          writtenTokenCountEstimate: 3,
        },
      ],
    });
  });

  it("summarizes Claude edit tool inputs", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "Edit",
        toolInput: {
          file_path: "/repo/src/App.svelte",
          old_string: "old\nline\n",
          new_string: "new\nline\nextra\n",
        },
      }),
    ).toEqual({
      title: "Edited App.svelte",
      files: [
        {
          path: "/repo/src/App.svelte",
          action: "edited",
          additions: 3,
          deletions: 2,
          writtenTokenCountEstimate: 4,
        },
      ],
    });
  });

  it("keeps Claude Write content as a full green diff", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "Write",
        toolInput: {
          file_path: "/repo/src/new.ts",
          content: "export const value = 1;\n",
        },
      }),
    ).toEqual({
      title: "Added new.ts",
      files: [
        {
          path: "/repo/src/new.ts",
          action: "added",
          additions: 1,
          raw: "@@ -0,0 +1,1 @@\n+export const value = 1;",
          writtenTokenCountEstimate: 6,
        },
      ],
    });
  });

  it("retains Python section replacement text as a partial-file preview", () => {
    const replacement = "### Preview/export parity (Non-Negotiable)\n\nBuilt-font previews must use the complete export pipeline.\n\n";
    const cmd = `python3 - <<'PY'\nfrom pathlib import Path\np=Path('AGENTS.md');s=p.read_text();start=s.index('### Built-font preview must match export');end=s.index('### Required investigation before changing code',start);s=s[:start]+'''${replacement}'''+s[end:];p.write_text(s)\nPY\ngit add AGENTS.md`;
    const block = { type: "tool_use" as const, toolName: "exec_command", toolUseId: "section-replace", toolInput: { cmd } };
    const summary = visualFileEditSummaryForBlock(block)!;
    expect(summary.files).toContainEqual(expect.objectContaining({ path: "AGENTS.md", preview: replacement, previewTitle: "Captured replacement content (partial file)" }));
    expect(summary.files[0].raw).toBeUndefined();
    const entries = buildVisualWorkDisplayEntries([{ message: { role: "assistant", blocks: [block] }, blocks: [block], messageIndex: 0 }]);
    expect(visualWorkOverview({ kind: "work", entries: [] }, entries).artifacts).toContainEqual(expect.objectContaining({ path: "AGENTS.md", preview: replacement }));
    const changed = { ...block, toolInput: { cmd: cmd.replace("p.write_text(s)", "s='different';p.write_text(s)") } };
    expect(visualFileEditSummaryForBlock(changed)?.files[0]?.preview).toBeUndefined();
    expect(visualFileEditSummaryForBlock({ ...block, toolInput: { cmd: cmd.replace("p.write_text(s)", "s+='suffix';p.write_text(s)") } })?.files[0]?.preview).toBeUndefined();
    expect(visualFileEditSummaryForBlock({ ...block, toolInput: { cmd: cmd.replace("s=s[:start]", "start=0;s=s[:start]") } })?.files[0]?.replacement).toBeUndefined();
    expect(visualFileEditSummaryForBlock({ ...block, toolInput: { cmd: cmd.replace("s=p.read_text()", "q=Path('OTHER.md');s=q.read_text()") } })?.files[0]?.replacement).toBeUndefined();
  });

  it("reconstructs section replacement diffs from earlier captured reads, not disk", () => {
    const replacement = "New heading\nnew text\n\n";
    const command = `python3 - <<'PY'\nfrom pathlib import Path\np=Path('AGENTS.md');s=p.read_text();start=s.index('Old heading');end=s.index('Next heading',start);s=s[:start]+'''${replacement}'''+s[end:];p.write_text(s)\nPY`;
    function overview(options: { path?: string; before?: string; intervening?: string; readCwd?: string; writeCwd?: string; delayedRead?: boolean; useWorkdir?: boolean; readCommand?: string } = {}) {
      const read = { type: "tool_use", toolName: "exec_command", toolUseId: "read-before", toolInput: { cmd: options.readCommand ?? `sed -n '10,14p' ${options.path ?? "AGENTS.md"}`, ...(options.readCwd ? { [options.useWorkdir ? "workdir" : "cwd"]: options.readCwd } : {}) } };
      const write = { type: "tool_use", toolName: "exec_command", toolUseId: "write-after", toolInput: { cmd: command, ...(options.writeCwd ? { cwd: options.writeCwd } : {}) } };
      const blocks = [
        [read], [{ type: "tool_result", toolUseId: "read-before", text: options.before ?? "Old heading\nold text\n\nNext heading\ncontext\n" }],
        ...(options.intervening ? [[{ type: "tool_use", toolName: "exec_command", toolUseId: "intervening-write", toolInput: { cmd: options.intervening } }]] : []),
        [write],
      ];
      if (options.delayedRead) [blocks[1], blocks[2]] = [blocks[2], blocks[1]];
      const entries = buildVisualWorkDisplayEntries(blocks.map((blocks, index) => ({ message: { role: blocks[0]?.type === "tool_result" ? "tool" : "assistant", blocks }, blocks, messageIndex: index })));
      return visualWorkOverview({ kind: "work", entries: [] }, entries);
    }
    const actual = overview();
    expect(actual.changedFiles.find(file => file.path === "AGENTS.md")).toMatchObject({ additions: 3, deletions: 3, diff: "@@ -10,3 +10,3 @@\n-Old heading\n-old text\n-\n+New heading\n+new text\n+" });
    expect(actual.artifacts.find(artifact => artifact.path === "AGENTS.md")?.changes?.find(change => change.action === "changed")?.diff).toContain("-old text\n");
    const writeEntry = [...actual.fileEdits.keys()].at(-1)!;
    const groupEntries = [{ kind: "entry" as const, entry: writeEntry }];
    expect(visualWorkOverview({}, groupEntries).changedFiles[0]?.diff).toBeUndefined();
    expect(visualWorkOverview({}, groupEntries, { fileEdits: actual.fileEdits }).changedFiles).toEqual(actual.changedFiles);
    expect(visualWorkOverview({}, groupEntries).changedFiles[0]?.diff).toBeUndefined();
    expect(overview({ before: "\nOld heading\nold text\n\nNext heading\n" }).changedFiles[0]?.diff).toStartWith("@@ -11,3 +11,3 @@");
    expect(overview({ before: `Script completed\nWall time 0.1 seconds\nOutput:\n${JSON.stringify({ output: "\nOld heading\nold text\n\nNext heading\n", exit_code: 0 })}` }).changedFiles[0]?.diff).toStartWith("@@ -11,3 +11,3 @@");
    for (const options of [
      { path: "OTHER.md" },
      { before: "Old heading\nold text\n[truncated]\nNext heading" },
      { before: "Old heading\nold text… [truncated by Treetop]\nNext heading" },
      { before: "Old heading\nfirst\nOld heading\nsecond\nNext heading" },
      { before: "Next heading\nOld heading\nold text\nNext heading" },
      { before: "Old heading\nno ending anchor" },
      { intervening: "cp /tmp/new AGENTS.md" },
      { intervening: "git reset --hard HEAD" },
      { delayedRead: true },
      { readCwd: "/repo/one", writeCwd: "/repo/two" },
      { readCwd: "/repo/one", writeCwd: "/repo/two", useWorkdir: true },
      { readCommand: "ssh host sed -n '10,14p' AGENTS.md" },
    ]) {
      expect(overview(options).changedFiles.find(file => file.path === "AGENTS.md")?.diff).toBeUndefined();
    }
  });

  it("summarizes files mutated by inline Python and JavaScript scripts", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: [
            "python3 - <<'PY'",
            "from pathlib import Path",
            "p = 'src/App.svelte'",
            "open(p, 'w').write('replacement')",
            "Path('tests/app.test.ts').write_text('test')",
            "PY",
          ].join("\n"),
        },
      }),
    ).toEqual({
      title: "Edited 2 files",
      files: [
        { path: "src/App.svelte", action: "edited" },
        {
          path: "tests/app.test.ts",
          action: "edited",
          raw: "@@ -0,0 +1,1 @@\n+test",
          writtenTokenCountEstimate: 1,
        },
      ],
    });

    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "node -e \"const p = 'generated.json'; writeFileSync(p, body); appendFileSync('trace.log', line)\"",
        },
      }),
    ).toEqual({
      title: "Edited 2 files",
      files: [
        { path: "generated.json", action: "edited" },
        { path: "trace.log", action: "edited" },
      ],
    });
  });

  it("keeps literal Python write_text bodies for artifact review", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: [
            "python3 - <<'PY'",
            "from pathlib import Path",
            "Path('docs/README.md').write_text('''# Package",
            "",
            "Install it with npm.",
            "''')",
            "PY",
          ].join("\n"),
        },
      }),
    ).toEqual({
      title: "Edited README.md",
      files: [
        {
          path: "docs/README.md",
          action: "edited",
          raw: [
            "@@ -0,0 +1,3 @@",
            "+# Package",
            "+",
            "+Install it with npm.",
          ].join("\n"),
          writtenTokenCountEstimate: 8,
        },
      ],
    });
  });

  it("combines shell heredocs, scripted edits, and direct filesystem mutations", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: [
            "cat > src/new.ts <<'EOF'",
            "one",
            "two",
            "EOF",
            "python3 - <<'PY'",
            "p='src/other.ts'; open(p,'w').write('changed')",
            "PY",
            "sed -i '' 's/old/new/' src/existing.ts",
            "cp /tmp/result.ts src/copied.ts",
          ].join("\n"),
        },
      }),
    ).toEqual({
      title: "Edited 4 files",
      files: [
        {
          path: "src/new.ts",
          action: "added",
          additions: 2,
          deletions: 0,
          raw: "@@ -0,0 +1,2 @@\n+one\n+two",
          writtenTokenCountEstimate: 2,
        },
        { path: "src/other.ts", action: "edited" },
        { path: "src/existing.ts", action: "edited" },
        { path: "src/copied.ts", action: "edited" },
      ],
    });
  });

  it("tracks shell redirection and tee destinations as written artifacts", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: [
            "npx vitest run src/lib/projectTimelineEdit.test.js > /tmp/fastvid-unit.log 2>&1",
            "npm run build >> '/tmp/fastvid build.log' 2>&1",
            "npx playwright test 2>/dev/null | tee -a /tmp/fastvid-browser.log",
          ].join("\n"),
        },
      }),
    ).toEqual({
      title: "Edited 3 files",
      files: [
        { path: "/tmp/fastvid-unit.log", action: "written" },
        { path: "/tmp/fastvid build.log", action: "edited" },
        { path: "/tmp/fastvid-browser.log", action: "edited" },
      ],
    });
  });

  it("does not mistake descriptor plumbing, sinks, or comparisons for files", () => {
    expect(
      visualFileEditSummaryForBlock({
        type: "tool_use",
        toolName: "exec_command",
        toolInput: {
          cmd: "node -e 'console.log(2 > 1)' 2>&1; rg needle src 2>/dev/null",
        },
      }),
    ).toBeUndefined();
  });

  it("does not mistake PHP member access in heredoc input for shell output redirection", () => {
    const block = {
      type: "tool_use", toolName: "exec_command", toolInput: {
        cmd: "ssh host php <<'PHP'\n<?php\n$client->post('https://example.com/api', ['headers' => []]);\nPHP\nprintf done > /tmp/done.log",
      },
    };
    expect(visualFileEditSummaryForBlock(block)?.files).toEqual([{ path: "/tmp/done.log", action: "written" }]);
  });
});
