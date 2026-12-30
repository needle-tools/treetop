import { beforeEach, describe, expect, test } from "bun:test";
import { visualToolIconNameForPreview, visualToolInlineScript, visualToolPreviewText } from "@treetop/nicifier";
import {
  CODEX_APP_HISTORY_TURNS_PAGE_SIZE,
  CodexDeferredEventBuffer,
  __resetCodexEventStreamsForTests,
  __setCodexEventSourceCtorForTests,
  canRequestOlderCodexAppThreadHistory,
  codexAppHistoryMessagesFromThread,
  codexAppHistoryMessagesFromTurnPage,
  codexAppThreadStartedAt,
  codexAppHistoryTurnIds,
  codexLiveMessagesFromEvent,
  codexLiveMessagesEndTurn,
  codexLiveMarkerFromEvent,
  codexLiveToolResultFromEvent,
  codexLiveToolUseFromEvent,
  codexRequestPresentation,
  codexRequestAllowsAction,
  codexRequestNeedsUserInteraction,
  codexVisibleWorking,
  codexEventReplayKey,
  codexQuestionRequestSummary,
  codexQuestionRequestTarget,
  codexRequestResponseResult,
  codexRequestSupportsPersistence,
  codexAppHistoryKey,
  codexAppHistoryFailureMessage,
  codexAppHistoryRetryDelayMs,
  codexToolInputQuality,
  codexEventThreadIdForSession,
  codexEventReplayKey,
  codexEventRequiresHistoryReconciliation,
  codexEventStreamRequiresHistoryReconciliation,
  codexRecoverableIssueFromEvent,
  codexEventResolvesRecoverableIssue,
  withoutResolvedCodexRecoverableIssueMessages,
  codexEventDeltaSupersededByCompletedItem,
  codexOffscreenProjectionAction,
  codexUsageEventBelongsToObservedTurn,
  codexEventLifecycleHandledStateOnly,
  codexEventVisualDelivery,
  codexAppEventDeliveryMode,
  codexAsyncQuestionAnswerText,
  CODEX_LIVE_OUTPUT_LIMIT,
  codexOutputDeltaNeedsToolUse,
  mergeCodexAppHistoryMessages,
  reconcileCodexAppHistoryMessages,
  shouldLoadCodexAppThreadHistory,
  shouldRunCodexAppLiveSurface,
  shouldSubscribeCodexAppLiveState,
  shouldUseCodexAppHistorySource,
  shouldApplyCodexAppHistoryResponse,
  shouldApplyCodexAppMutation,
  subscribeCodexEvents,
  resolveTerminalWorking,
  replaceCodexCliStates,
  codexCliStates,
  isCodexCliWorking,
  type CodexAppEvent,
  type CodexEventStreamState,
} from "../src/codex-event-stream";
import { get } from "svelte/store";
import { createVisualSubagentTracker } from "../src/last-user-message";

test("CLI state survives I/O animation and silence and is isolated by daemon/session", () => {
  replaceCodexCliStates([{ source: "a.jsonl", sessionId: "a", working: true }]);
  replaceCodexCliStates(
    [{ source: "a.jsonl", sessionId: "a", working: false }],
    "remote",
  );
  const states = get(codexCliStates);
  expect(isCodexCliWorking(states, "a.jsonl")).toBe(true);
  expect(isCodexCliWorking(states, "__new__:codex:x", "a")).toBe(true);
  expect(isCodexCliWorking(states, "a.jsonl", "a", "remote")).toBe(false);
  expect(isCodexCliWorking(states, "unknown")).toBe(false);
  expect(resolveTerminalWorking("codex", true, false)).toBe(false);
  expect(resolveTerminalWorking("codex", false, true)).toBe(true);
  expect(resolveTerminalWorking("claude", true, false)).toBe(true);
  expect(resolveTerminalWorking("codex", true, true, true)).toBe(false);
  expect(resolveTerminalWorking("codex", false, true, false)).toBe(true);
  expect(resolveTerminalWorking("codex", true, true, false, { id: "", state: "idle" })).toBe(false);
  expect(resolveTerminalWorking("codex", false, false, false, { id: "", state: "working" })).toBe(true);
  expect(resolveTerminalWorking("shell", false, false, false, { id: "task", state: "working" })).toBe(true);
  replaceCodexCliStates([]);
  expect(isCodexCliWorking(get(codexCliStates), "a.jsonl")).toBe(false);
});

test("approval waiting takes the visible working state until resolved", () => {
  expect(codexVisibleWorking(true, false)).toBe(true);
  expect(codexVisibleWorking(true, true)).toBe(false);
  expect(codexVisibleWorking(false, true)).toBe(false);
  expect(codexVisibleWorking(false, false)).toBe(false);
});

test("same-millisecond notifications retain distinct turn and item identities without sequence numbers", () => {
  const event: CodexAppEvent = {
    kind: "notification",
    method: "item/completed",
    threadId: "thread",
    turnId: "turn-1",
    receivedAt: "2026-10-01T10:00:00.000Z",
    params: { item: { id: "user-1", type: "userMessage" } },
  };
  expect(codexEventReplayKey(event)).not.toBe(
    codexEventReplayKey({
      ...event,
      params: { item: { id: "answer-1", type: "agentMessage" } },
    }),
  );
  expect(codexEventReplayKey(event)).not.toBe(
    codexEventReplayKey({ ...event, turnId: "turn-2" }),
  );
  expect(codexEventReplayKey(event)).toBe(codexEventReplayKey({ ...event }));
});
import {
  buildVisualTranscriptItems,
  buildVisualWorkDisplayEntries,
  mergeVisualSessionMessages,
  visualSubagentMetaFromBlocks,
  visualWorkOverview,
  visualWorkSummary,
} from "../src/last-user-message";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  listeners = new Map<string, Array<(evt: MessageEvent) => void>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (evt: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type: string, data: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ data: JSON.stringify(data) } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
  }
}

function event(threadId: string, seq: number): CodexAppEvent {
  return {
    kind: "notification",
    method: "turn/status",
    params: { active: true },
    threadId,
    receivedAt: "2026-06-18T00:00:00.000Z",
    seq,
  };
}

describe("codex event stream hub", () => {
  test("uses the app-server thread creation time as the stable session start", () => {
    expect(
      codexAppThreadStartedAt({
        id: "thread-1",
        createdAt: 1_789_646_010,
        turns: [
          { id: "latest", startedAt: 1_790_161_409 },
          { id: "older", startedAt: 1_790_161_364 },
        ],
      }),
    ).toBe("2026-09-17T11:53:30.000Z");
    expect(codexAppThreadStartedAt({ createdAt: "invalid" })).toBeUndefined();
    expect(codexAppThreadStartedAt(null)).toBeUndefined();
  });

  test("presents Computer Use elicitations without exposing the protocol envelope", () => {
    const request: CodexAppEvent = {
      kind: "request",
      id: 2,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        serverName: "cua_repl",
        mode: "form",
        message: 'Allow Computer Use to use "Google Chrome"?',
        requestedSchema: { type: "object", properties: {} },
        _meta: {
          connector_name: "Computer Use",
          riskLevel: "high",
          subtitle: "Carefully monitor Codex while it uses this app.",
          tool_params_display: [
            { display_name: "App", name: "app", value: "Google Chrome" },
          ],
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-09-12T19:18:03.176Z",
    };

    expect(codexRequestPresentation(request)).toEqual({
      title: "Computer Use request",
      preview: 'Allow Computer Use to use "Google Chrome"?',
      structured: true,
      riskLevel: "high",
      description: "Carefully monitor Codex while it uses this app.",
      details: [{ label: "App", value: "Google Chrome" }],
    });
  });

  test("normalizes browser completion as a titled status in history and live events", () => {
    const item = { type: "agentMessage", id: "browser-status", phase: "commentary",
      text: '::browser-complete{title="Task complete in the browser"}' };
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item] }] });
    const live = codexLiveMessagesFromEvent({
      kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-12-20T20:00:00Z", params: { item },
    }, {});
    for (const messages of [history, live]) {
      expect(messages[0]?.id).toBe("codex-agent-browser-status");
      expect(messages[0]?.blocks).toEqual([
        { type: "marker", text: "[Codex browser complete]", title: "Task complete in the browser" },
      ]);
      expect(codexLiveMessagesEndTurn(messages)).toBe(false);
    }
    const prose = { ...item, phase: "final_answer", text: `Example syntax: \`${item.text}\`` };
    expect(codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [prose] }] })[0]?.blocks)
      .toEqual([{ type: "text", text: prose.text }]);
  });

  test("normalizes Git activity in a reply while preserving code examples", () => {
    const example = '::git-commit{cwd="/example"}';
    const code = ["```text", example, "```"].join("\n");
    const draft = [':::writing{variant="standard" id="example"}', example, ":::"].join("\n");
    const item = { type: "agentMessage", id: "git-status-reply", phase: "final_answer",
      text: [code, "", draft, "", '::git-create-branch{cwd="/repo" branch="work/review"}',
        '::git-commit{cwd="/repo"}', '::git-push{cwd="/repo" branch="work/review"}',
        "", "The review is ready."].join("\n") };
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item] }] });
    const live = codexLiveMessagesFromEvent({
      kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-12-20T20:00:00Z", params: { item },
    }, {});
    for (const messages of [history, live]) {
      expect(messages[0]?.blocks).toEqual([
        { type: "text", text: code + "\n\n" + draft + "\n" },
        { type: "marker", text: "[Codex git create branch: work/review]" },
        { type: "marker", text: "[Codex git commit]" },
        { type: "marker", text: "[Codex git push: work/review]" },
        { type: "text", text: "\nThe review is ready." },
      ]);
      expect(codexLiveMessagesEndTurn(messages)).toBe(false);
    }
  });

  test("nicifies Computer Use consistently in app-server history and live items", () => {
    const args = {
      title: "Saving the draft",
      code: `await tab.playwright.getByRole("button", { name: "Save" }).click();
await tab.cua.click({ x: 120, y: 80 });
await app.pressKey('super+s');`,
    };
    const item = { type: "mcpToolCall", id: "cua-1", server: "cua_repl", tool: "js", arguments: args };
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item] }] });
    const live = codexLiveMessagesFromEvent({
      kind: "notification", method: "item/started", turnId: "turn",
      receivedAt: "2026-12-20T20:00:00Z", params: { item },
    }, {});
    for (const messages of [history, live]) {
      const block = messages.flatMap(({ blocks }) => blocks).find(({ type }) => type === "tool_use");
      expect(visualToolIconNameForPreview(block)).toBe("computer_use");
      expect(visualToolPreviewText(block)).toBe('Saving the draft · Click “Save” · Click (120, 80) · Press super+s');
      expect(visualToolInlineScript(block)).toMatchObject({ language: "js", code: args.code });
    }
    expect(visualToolIconNameForPreview({ type: "tool_use", toolName: "js", toolInput: args })).not.toBe("computer_use");
  });

  test("shows Computer Use destinations, locator details and the full action list", () => {
    const block = { type: "tool_use" as const, toolName: "computer_use", toolInput: {
      title: "Checking the review page",
      code: `await cua.getTab({url: "https://example.test/review?token=private"});
await tab.playwright.getByRole("button", {name: "Review"}).first().click();
await tab.playwright.getByText("Done").filter({visible: true}).waitFor({state:"visible"});
await tab.dev.logs({filter: "review", limit: 20});
await tab.cua.scroll({scrollY: -120, scrollX: 0});`,
    } };
    expect(visualToolPreviewText(block)).toBe("Checking the review page · Select tab example.test/review · Click “Review” · Wait for “Done” to be visible · +2 more");
  });

  test("shares Functions helper parsing between app-server history and live events", () => {
    const items = [
      { type: "custom_tool_call", name: "exec", call_id: "define",
        input: 'store("shell", `async (cmd) => text(await tools.exec_command({cmd}))`)' },
      { type: "custom_tool_call", name: "exec", call_id: "call",
        input: 'await eval(load("shell"))(`git status --short`)' },
    ];
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items }] });
    const context = {};
    const live = items.flatMap(item => codexLiveMessagesFromEvent({
      kind: "notification", method: "item/started", turnId: "turn",
      receivedAt: "2026-12-20T20:00:00Z", params: { item },
    }, context));
    for (const messages of [history, live]) {
      const block = messages.flatMap(({ blocks }) => blocks).find(({ toolUseId }) => toolUseId === "call");
      expect(visualToolPreviewText(block)).toBe("Check git status");
    }
    codexLiveMessagesFromEvent({
      kind: "notification", method: "item/started", turnId: "turn",
      receivedAt: "2026-12-20T20:00:01Z", params: { item: {
        ...items[0], call_id: "replace", input: 'store("shell", "another value")',
      } },
    }, context);
    const completion = codexLiveMessagesFromEvent({
      kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-12-20T20:00:02Z", params: { item: items[1] },
    }, context);
    const completed = completion.flatMap(({ blocks }) => blocks).find(({ toolUseId }) => toolUseId === "call");
    expect(visualToolPreviewText(completed)).toBe("Check git status");

    const resumed = {};
    codexAppHistoryMessagesFromTurnPage({ turns: [{ id: "turn", items: [items[0]] }] }, resumed, { seedToolScripts: true });
    const resumedLive = codexLiveMessagesFromEvent({
      kind: "notification", method: "item/started", turnId: "next-turn",
      receivedAt: "2026-12-20T20:01:00Z", params: { item: items[1] },
    }, resumed);
    expect(visualToolPreviewText(resumedLive.flatMap(({ blocks }) => blocks).find(({ toolUseId }) => toolUseId === "call"))).toBe("Check git status");
  });

  test("gives runtime-dependent Functions scripts and utility calls readable labels", () => {
    const raw = 'await eval(load("build"))(runtimeArgs)';
    const event: CodexAppEvent = {
      kind: "notification", method: "item/started", turnId: "turn",
      receivedAt: "2026-12-20T20:00:00Z", params: { item: {
        type: "custom_tool_call", name: "exec", call_id: "dynamic", input: raw,
      } },
    };
    const live = codexLiveMessagesFromEvent(event, {});
    expect(live[0]?.blocks[0]).toMatchObject({ toolName: "codex_tool_script", toolInput: raw });
    expect(visualToolPreviewText(live[0]?.blocks[0])).toBe("Run saved helper “build”");
    const mixed = codexLiveMessagesFromEvent({
      ...event,
      params: { item: {
        ...event.params.item as Record<string, unknown>, call_id: "mixed",
        input: `${raw}; await tools.exec_command({ cmd: "git status --short" });`,
      } },
    }, {});
    expect(mixed[0]?.blocks[0]).toMatchObject({
      toolName: "exec_command",
      toolInvocations: [
        { toolName: "codex_tool_script", toolInput: raw.slice("await ".length) },
        { toolName: "exec_command", toolInput: { cmd: "git status --short" } },
      ],
    });
    const shell = codexLiveMessagesFromEvent({
      ...event,
      params: { item: {
        ...event.params.item as Record<string, unknown>, call_id: "direct",
        name: "exec_command", input: "git status --short",
      } },
    }, {});
    expect(visualToolPreviewText(shell[0]?.blocks[0])).toBe("Check git status");
    for (const [name, input, label] of [
      ["wait", { cell_id: "g4:9", yield_time_ms: 1000 }, "Wait for background tool"],
      ["sleep", { duration_ms: 1500 }, "Wait 1.5s"],
      ["clock.curr_time", {}, "Check current time"],
      ["send_message_to_user_async", { message: "**Build finished.**\nWould you like to review it?" }, "Update user · Build finished."],
    ] as const) {
      expect(visualToolPreviewText({ type: "tool_use", toolName: name, toolInput: input })).toBe(label);
    }
  });

  test("presents parsed command approvals through the shared command nicifier", () => {
    const request: CodexAppEvent = {
      kind: "request",
      id: 17,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "command-1",
        cwd: "/repo",
        commandActions: [
          {
            type: "unknown",
            command: "git restore js/package~/src/engine/example.ts",
          },
        ],
      },
      receivedAt: "2026-09-14T08:46:16.000Z",
    };

    expect(codexRequestPresentation(request)).toEqual({
      title: "Command approval",
      preview: "Restore example.ts",
      structured: true,
      details: [
        {
          label: "Command",
          value: "git restore js/package~/src/engine/example.ts",
        },
        { label: "Folder", value: "/repo" },
      ],
    });
  });

  test("answers MCP elicitations with the app-server response contract", () => {
    const request: CodexAppEvent = {
      kind: "request",
      id: 2,
      method: "mcpServer/elicitation/request",
      params: {
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
        _meta: { persist: ["session", "always"] },
      },
      receivedAt: "2026-09-12T19:18:03.176Z",
    };

    expect(codexRequestResponseResult(request, "accept")).toEqual({
      action: "accept",
      content: null,
      _meta: null,
    });
    expect(codexRequestResponseResult(request, "acceptForSession")).toEqual({
      action: "accept",
      content: null,
      _meta: { persist: "session" },
    });
    expect(codexRequestResponseResult(request, "acceptAlways")).toEqual({
      action: "accept",
      content: null,
      _meta: { persist: "always" },
    });
    expect(codexRequestResponseResult(request, "decline")).toEqual({
      action: "decline",
      content: null,
      _meta: null,
    });
    expect(codexRequestResponseResult(request, "cancel")).toEqual({
      action: "cancel",
      content: null,
      _meta: null,
    });
    expect(codexRequestSupportsPersistence(request, "session")).toBe(true);
    expect(codexRequestSupportsPersistence(request, "always")).toBe(true);
  });

  test("returns structured MCP form answers as elicitation content", () => {
    const request: CodexAppEvent = {
      kind: "request",
      id: 4,
      method: "mcpServer/elicitation/request",
      params: {
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: { account: { type: "string" } },
        },
      },
      receivedAt: "2026-09-12T19:18:03.176Z",
    };

    expect(
      codexRequestResponseResult(request, "accept", { account: "Needle" }),
    ).toEqual({
      action: "accept",
      content: { account: "Needle" },
      _meta: null,
    });
  });

  test("preserves existing Codex approval and user-input response shapes", () => {
    const request = (method: string, params: Record<string, unknown> = {}) => ({
      kind: "request" as const,
      id: 3,
      method,
      params,
      receivedAt: "2026-09-12T19:18:03.176Z",
    });

    expect(
      codexRequestResponseResult(request("execCommandApproval"), "accept"),
    ).toEqual({ decision: "approved" });
    expect(
      codexRequestResponseResult(request("execCommandApproval"), "decline"),
    ).toEqual({ decision: { denied: { rejection: "User declined" } } });
    expect(
      codexRequestResponseResult(
        request("item/commandExecution/requestApproval"),
        "acceptForSession",
      ),
    ).toEqual({ decision: "acceptForSession" });
    const commandWithPolicy = request(
      "item/commandExecution/requestApproval",
      {
        availableDecisions: [
          "accept",
          {
            acceptWithExecpolicyAmendment: {
              proposed_execpolicy_amendment: ["git", "status"],
            },
          },
          {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { host: "example.com", action: "allow" },
            },
          },
          "cancel",
        ],
      },
    );
    expect(codexRequestAllowsAction(commandWithPolicy, "accept")).toBe(true);
    expect(codexRequestAllowsAction(commandWithPolicy, "acceptForSession")).toBe(
      false,
    );
    expect(codexRequestAllowsAction(commandWithPolicy, "decline")).toBe(false);
    expect(
      codexRequestAllowsAction(commandWithPolicy, "acceptWithExecpolicyAmendment"),
    ).toBe(true);
    expect(
      codexRequestAllowsAction(commandWithPolicy, "applyNetworkPolicyAmendment"),
    ).toBe(true);
    expect(
      codexRequestResponseResult(
        commandWithPolicy,
        "acceptWithExecpolicyAmendment",
      ),
    ).toEqual({
      decision: {
        acceptWithExecpolicyAmendment: {
          execpolicy_amendment: ["git", "status"],
        },
      },
    });
    expect(
      codexRequestResponseResult(
        commandWithPolicy,
        "applyNetworkPolicyAmendment",
      ),
    ).toEqual({
      decision: {
        applyNetworkPolicyAmendment: {
          network_policy_amendment: { host: "example.com", action: "allow" },
        },
      },
    });
    expect(
      codexRequestResponseResult(
        request("item/fileChange/requestApproval"),
        "cancel",
      ),
    ).toEqual({ decision: "cancel" });
    expect(
      codexRequestResponseResult(
        request("item/permissions/requestApproval", {
          permissions: { network: true },
        }),
        "accept",
      ),
    ).toEqual({ permissions: { network: true }, scope: "turn" });
    expect(
      codexRequestResponseResult(
        request("item/permissions/requestApproval", {
          permissions: { network: { enabled: true } },
        }),
        "acceptForSession",
      ),
    ).toEqual({
      permissions: { network: { enabled: true } },
      scope: "session",
    });
    expect(
      codexRequestResponseResult(request("item/tool/requestUserInput"), "accept", {
        choice: { answers: ["Yes"] },
      }),
    ).toEqual({ answers: { choice: { answers: ["Yes"] } } });
    expect(() =>
      codexRequestResponseResult(request("currentTime/read"), "accept"),
    ).toThrow("is not a user-interaction request");
  });

  test("separates every generated app-server request from host callbacks", () => {
    const interactive = [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
      "item/tool/requestUserInput",
      "mcpServer/elicitation/request",
      "item/permissions/requestApproval",
      "applyPatchApproval",
      "execCommandApproval",
    ];
    const hostCallbacks = [
      "item/tool/call",
      "account/chatgptAuthTokens/refresh",
      "attestation/generate",
      "currentTime/read",
    ];

    expect(interactive.every(codexRequestNeedsUserInteraction)).toBe(true);
    expect(hostCallbacks.every((method) => !codexRequestNeedsUserInteraction(method))).toBe(
      true,
    );
  });

  test("separates pending questions from approvals and counts every question", () => {
    const requests: CodexAppEvent[] = [
      {
        kind: "request",
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { command: "git status" },
        receivedAt: "2026-09-29T10:00:00.000Z",
      },
      {
        kind: "request",
        id: 2,
        method: "item/tool/requestUserInput",
        params: {
          questions: [
            { id: "scope", question: "Which scope?" },
            { id: "format", question: "Which format?" },
          ],
        },
        receivedAt: "2026-09-29T10:00:01.000Z",
      },
      {
        kind: "request",
        id: 3,
        method: "item/tool/requestUserInput",
        params: {},
        receivedAt: "2026-09-29T10:00:02.000Z",
      },
    ];

    const summary = codexQuestionRequestSummary(requests);
    expect(summary.questionRequests.map((request) => request.id)).toEqual([2, 3]);
    expect(summary.otherRequests.map((request) => request.id)).toEqual([1]);
    expect(summary.questionCount).toBe(3);
    expect(codexQuestionRequestTarget(requests, "2:format")).toEqual({
      request: requests[1],
      questionId: "format",
    });
    expect(codexQuestionRequestTarget(requests, "99:missing")).toBeUndefined();
  });

  beforeEach(() => {
    FakeEventSource.instances = [];
    __resetCodexEventStreamsForTests();
    __setCodexEventSourceCtorForTests(FakeEventSource);
  });

  test("shares one EventSource for multiple subscribers on the same daemon", () => {
    const a: CodexAppEvent[] = [];
    const b: CodexAppEvent[] = [];

    const offA = subscribeCodexEvents(undefined, "t1", {
      onEvent: (e) => a.push(e),
    });
    const offB = subscribeCodexEvents(undefined, "t1", {
      onEvent: (e) => b.push(e),
    });

    expect(FakeEventSource.instances.length).toBe(1);
    expect(FakeEventSource.instances[0]?.url).toBe("/api/codex-app/events");

    FakeEventSource.instances[0]?.emit("codex", event("t1", 1));
    expect(a.map((e) => e.seq)).toEqual([1]);
    expect(b.map((e) => e.seq)).toEqual([1]);

    offA();
    expect(FakeEventSource.instances[0]?.closed).toBe(false);
    offB();
    expect(FakeEventSource.instances[0]?.closed).toBe(true);
  });

  test("keeps one shared stream per daemon, not per thread", () => {
    subscribeCodexEvents(undefined, "t1", { onEvent: () => {} });
    subscribeCodexEvents(undefined, "t2", { onEvent: () => {} });
    subscribeCodexEvents("remote-1", "t1", { onEvent: () => {} });

    expect(FakeEventSource.instances.map((es) => es.url)).toEqual([
      "/api/codex-app/events",
      "/api/daemons/remote-1/codex-app/events",
    ]);
  });

  test("filters shared daemon events by subscriber thread", () => {
    const a: CodexAppEvent[] = [];
    const b: CodexAppEvent[] = [];

    subscribeCodexEvents(undefined, "t1", { onEvent: (e) => a.push(e) });
    subscribeCodexEvents(undefined, "t2", { onEvent: (e) => b.push(e) });

    expect(FakeEventSource.instances.length).toBe(1);
    FakeEventSource.instances[0]?.emit("codex", event("t1", 1));
    FakeEventSource.instances[0]?.emit("codex", event("t2", 2));
    FakeEventSource.instances[0]?.emit("codex", {
      kind: "notification",
      method: "mcpServer/startupStatus/updated",
      params: { name: "server", status: "starting" },
      receivedAt: "2026-06-18T00:00:00.000Z",
      seq: 3,
    });

    expect(a.map((e) => e.seq)).toEqual([1]);
    expect(b.map((e) => e.seq)).toEqual([2]);
  });

  test("coalesces token-rate live deltas before subscriber delivery", async () => {
    const received: CodexAppEvent[] = [];
    subscribeCodexEvents(undefined, "t1", {
      onEvent: (entry) => received.push(entry),
    });
    for (let seq = 1; seq <= 10_000; seq += 1) {
      FakeEventSource.instances[0]?.emit("codex", {
        kind: "notification",
        method: "item/agentMessage/delta",
        params: {
          threadId: "t1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: "x",
        },
        threadId: "t1",
        turnId: "turn-1",
        receivedAt: "2026-09-29T00:00:00.000Z",
        seq,
      });
    }

    expect(received).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(received.length).toBeLessThan(4);
    expect(received.map((entry) => entry.params.delta).join("")).toBe(
      "x".repeat(10_000),
    );
  });

  test("interleaved streams compact per thread and keep item boundaries and text order", () => {
    const received = Array.from({ length: 50 }, () => [] as string[]);
    for (const [index, text] of received.entries()) {
      subscribeCodexEvents(undefined, "t" + index, {
        batchItems: true,
        onEvent: e => text.push(String(e.params.delta ?? e.method)),
      });
    }
    const emit = (start: number) => FakeEventSource.instances[0]!.emit("codex",
      Array.from({ length: 500 }, (_, i) => ({
        ...event("t" + (i % 50), start + i),
        method: "item/agentMessage/delta",
        params: { itemId: "reply", turnId: "turn", delta: String(Math.floor(i / 50)) },
      })),
    );
    emit(0);
    FakeEventSource.instances[0]!.emit("codex", { ...event("t0", 500), method: "item/completed" });
    emit(501);
    FakeEventSource.instances[0]!.emit("codex", event("t0", 1001));
    expect(received[0]).toEqual(["0123456789", "item/completed", "0123456789", "turn/status"]);
    for (const text of received.slice(1)) {
      expect(text.join("")).toBe("01234567890123456789");
      expect(text.length).toBeLessThanOrEqual(2);
    }
  });

  test("routing via params preserves repeated items, turn changes and unsubscribe boundaries", () => {
    const seen: string[] = [];
    const subscribe = () => subscribeCodexEvents(undefined, "a", {
      onEvent: e => seen.push(String(e.params.delta)),
    });
    const first = subscribe();
    const other: string[] = [];
    subscribeCodexEvents(undefined, "b", { onEvent: e => other.push(String(e.params.delta)) });
    const send = (stream: string[][]) => FakeEventSource.instances[0]!.emit("codex",
      stream.map(([threadId, itemId, turnId, delta], i) => ({
        ...event(threadId!, i), threadId: undefined, method: "item/agentMessage/delta",
        params: { threadId, itemId, turnId, delta },
      })),
    );
    send([
      ["a", "m", "1", "first"], ["b", "m", "1", "x"], ["a", "m", "1", " part"],
      ["a", "n", "1", "second"], ["a", "m", "1", "third"], ["a", "m", "2", "fourth"],
    ]);
    first();
    const second = subscribe();
    first();
    send([["a", "m", "2", "fifth"]]);
    second();
    expect(seen).toEqual(["first part", "second", "third", "fourth", "fifth"]);
    expect(other).toEqual(["x"]);
  });

  test("a daemon-wide observer sees interleaved streams in wire order until it unsubscribes", () => {
    const seen: string[] = [];
    const local: string[] = [];
    const off = subscribeCodexEvents(undefined, undefined, {
      onEvent: e => seen.push(String(e.params.delta ?? e.method)),
    });
    subscribeCodexEvents(undefined, "a", {
      onEvent: e => local.push(String(e.params.delta ?? e.method)),
    });
    subscribeCodexEvents(undefined, "b", { onEvent: () => {} });
    const interleave = () => FakeEventSource.instances[0]!.emit("codex",
      ["a", "b", "a"].map((threadId, i) => ({
        ...event(threadId, i), method: "item/agentMessage/delta",
        params: { itemId: "m", delta: String(i) },
      })),
    );
    interleave();
    off();
    interleave();
    FakeEventSource.instances[0]!.emit("codex", event("a", 9));
    expect(seen).toEqual(["0", "1", "2"]);
    expect(local).toEqual(["0", "2", "02", "turn/status"]);
  });

  test("accepts daemon transport batches and preserves event order", () => {
    const received: CodexAppEvent[] = [];
    subscribeCodexEvents(undefined, "t1", {
      onEvent: (entry) => received.push(entry),
    });

    FakeEventSource.instances[0]?.emit("codex", [
      event("t1", 1),
      event("t2", 2),
      event("t1", 3),
    ]);

    expect(received.map((entry) => entry.seq)).toEqual([1, 3]);
  });

  test("projects a recorded-scale transport burst through bounded visual deliveries", async () => {
    const received: CodexAppEvent[] = [];
    subscribeCodexEvents(undefined, "t1", {
      onEvent: (entry) => received.push(entry),
    });

    const events = Array.from({ length: 30_000 }, (_, index) => ({
      kind: "notification" as const,
      method: "item/agentMessage/delta",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        itemId: "message-1",
        delta: "x",
      },
      threadId: "t1",
      turnId: "turn-1",
      receivedAt: "2026-09-29T00:00:00.000Z",
      seq: index + 1,
    }));
    for (let offset = 0; offset < events.length; offset += 256) {
      FakeEventSource.instances[0]?.emit(
        "codex",
        events.slice(offset, offset + 256),
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(received.length).toBeLessThan(10);
    expect(received.map((entry) => entry.params.delta).join("")).toBe(
      "x".repeat(30_000),
    );
  });

  test("a disconnect publishes queued items before the reconnect state", () => {
    const received: string[] = [];
    subscribeCodexEvents(undefined, "t1", {
      batchItems: true, onEvent: e => received.push(e.method),
      onState: state => received.push(state),
    });
    const stream = FakeEventSource.instances[0]!;
    stream.onopen?.();
    stream.emit("codex", { ...event("t1", 1), method: "item/completed" });
    stream.onerror?.();
    stream.onopen?.();
    expect(received).toEqual(["connecting", "live", "item/completed", "reconnecting", "live"]);
  });

  test("a visual subscriber gets a burst in order before turn completion or a user request", () => {
    const received: number[] = [];
    subscribeCodexEvents(undefined, "t1", {
      batchItems: true, onEvent: e => received.push(e.seq!),
    });
    const emit = (method: string, seq: number, kind = "notification") =>
      FakeEventSource.instances[0]?.emit("codex", { ...event("t1", seq), method, kind });
    emit("item/started", 1);
    emit("item/completed", 2);
    emit("thread/tokenUsage/updated", 3);
    expect(received).toEqual([]);
    emit("item/commandExecution/requestApproval", 4, "request");
    expect(received).toEqual([1, 2, 3, 4]);
    emit("item/completed", 5);
    emit("turn/completed", 6);
    expect(received).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("flushes pending deltas before an immediate item snapshot", () => {
    const received: CodexAppEvent[] = [];
    subscribeCodexEvents(undefined, "t1", {
      onEvent: (entry) => received.push(entry),
    });
    FakeEventSource.instances[0]?.emit("codex", {
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { threadId: "t1", turnId: "turn-1", itemId: "m1", delta: "hi" },
      threadId: "t1",
      turnId: "turn-1",
      receivedAt: "2026-09-29T00:00:00.000Z",
      seq: 1,
    });
    FakeEventSource.instances[0]?.emit("codex", {
      kind: "notification",
      method: "item/completed",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        item: { id: "m1", type: "agentMessage", text: "hi" },
      },
      threadId: "t1",
      turnId: "turn-1",
      receivedAt: "2026-09-29T00:00:00.010Z",
      seq: 2,
    });

    expect(received.map((entry) => entry.method)).toEqual([
      "item/agentMessage/delta",
      "item/completed",
    ]);
  });

  test("does not replay pre-subscription traffic into a newly mounted surface", () => {
    const a: CodexAppEvent[] = [];
    const b: CodexAppEvent[] = [];

    subscribeCodexEvents(undefined, "t1", { onEvent: (e) => a.push(e) });
    FakeEventSource.instances[0]?.emit("codex", event("t1", 1));
    FakeEventSource.instances[0]?.emit("codex", event("t2", 2));
    subscribeCodexEvents(undefined, "t1", { onEvent: (e) => b.push(e) });

    expect(a.map((e) => e.seq)).toEqual([1]);
    expect(b).toEqual([]);
  });

  test("a passing row can sample recent assistant text without consuming or mixing events", () => {
    const buffer = new CodexDeferredEventBuffer();
    const completed = new Set<string>();
    const push = (method: string, delta: string, itemId = "answer") =>
      buffer.push({ ...event("t1", 1), method, params: { itemId, delta } });
    push("item/reasoning/textDelta", "private");
    push("item/commandExecution/outputDelta", "internal");
    expect(buffer.previewAgentText(completed)).toBe("");
    push("item/agentMessage/delta", "Checking");
    push("item/agentMessage/delta", " now");
    expect(buffer.previewAgentText(completed)).toBe("Checking now");
    completed.add("answer");
    expect(buffer.previewAgentText(completed)).toBe("");
    push("item/agentMessage/delta", "a".repeat(900) + " done", "other");
    const excerpt = buffer.previewAgentText(completed);
    expect(excerpt.endsWith(" done")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(600);
    const replay = buffer.drain();
    expect(replay.complete).toBe(true);
    expect(replay.events.map(entry => entry.params.delta)).toEqual([
      "private", "internal", "Checking now", "a".repeat(900) + " done",
    ]);
    expect(buffer.previewAgentText(completed)).toBe("");
  });

  test("a parallel command cannot erase the passing reply or carry it into another turn", () => {
    const buffer = new CodexDeferredEventBuffer();
    const completed = new Set<string>();
    const push = (method: string, delta: string, turnId = "current", threadId = "thread") =>
      buffer.push({ ...event(threadId, 1), turnId, method, params: { itemId: method, delta } });
    const text = "item/agentMessage/delta";
    const command = "item/commandExecution/outputDelta";
    push(text, "Reviewing files");
    push(command, "private output");
    push("item/reasoning/textDelta", "private reasoning");
    expect(buffer.previewAgentText(completed)).toBe("Reviewing files");
    completed.add(text);
    expect(buffer.previewAgentText(completed)).toBe("");
    completed.clear();
    push(command, "next", "following");
    expect(buffer.previewAgentText(completed)).toBe("");
    push(text, "Latest", "following");
    push(command, "elsewhere", "following", "other");
    expect(buffer.previewAgentText(completed)).toBe("");
    expect(buffer.drain().events.map(entry => entry.params.delta)).toEqual([
      "Reviewing files", "private output", "private reasoning", "next", "Latest", "elsewhere",
    ]);
  });

  test("compacts adjacent deferred deltas without changing their projection", () => {
    const deferred = new CodexDeferredEventBuffer();
    for (let seq = 1; seq <= 10_000; seq += 1) {
      deferred.push({
        kind: "notification",
        method: "item/agentMessage/delta",
        params: {
          threadId: "t1",
          turnId: "turn-1",
          itemId: "message-1",
          delta: `${seq},`,
        },
        threadId: "t1",
        turnId: "turn-1",
        receivedAt: "2026-09-29T00:00:00.000Z",
        seq,
      });
    }

    const drained = deferred.drain();
    expect(drained.complete).toBe(true);
    expect(drained.events.length).toBeLessThan(20);
    expect(drained.events.map((entry) => entry.params.delta).join("")).toBe(
      Array.from({ length: 10_000 }, (_, index) => `${index + 1},`).join(""),
    );
    expect(deferred.hasEvents).toBe(false);
  });

  test("preserves interleaved deferred event order", () => {
    const deferred = new CodexDeferredEventBuffer();
    const delta = (seq: number, itemId: string, text: string): CodexAppEvent => ({
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { threadId: "t1", turnId: "turn-1", itemId, delta: text },
      threadId: "t1",
      turnId: "turn-1",
      receivedAt: "2026-09-29T00:00:00.000Z",
      seq,
    });
    deferred.push(delta(1, "a", "one"));
    deferred.push(delta(2, "a", " two"));
    deferred.push(delta(3, "b", "other"));
    deferred.push(delta(4, "a", " three"));

    expect(
      deferred.drain().events.map((entry) => [
        entry.params.itemId,
        entry.params.delta,
      ]),
    ).toEqual([
      ["a", "one two"],
      ["b", "other"],
      ["a", " three"],
    ]);
  });

  test("marks deferred catch-up incomplete when its byte budget is exceeded", () => {
    const deferred = new CodexDeferredEventBuffer(100);
    deferred.push({
      ...event("t1", 1),
      method: "item/agentMessage/delta",
      params: { threadId: "t1", itemId: "a", delta: "x".repeat(101) },
    });

    expect(deferred.drain()).toEqual({ complete: false, events: [] });
  });

  test("reports connection state to each subscriber", () => {
    const states: CodexEventStreamState[] = [];

    subscribeCodexEvents(undefined, "t1", { onState: (s) => states.push(s) });
    FakeEventSource.instances[0]?.onopen?.();
    FakeEventSource.instances[0]?.onerror?.();

    expect(states).toEqual(["connecting", "live", "reconnecting"]);
  });

  test("reconciles authoritative history after a stream reconnect", () => {
    expect(
      codexEventStreamRequiresHistoryReconciliation("reconnecting", "live"),
    ).toBe(true);
    expect(
      codexEventStreamRequiresHistoryReconciliation("connecting", "live"),
    ).toBe(false);
    expect(
      codexEventStreamRequiresHistoryReconciliation("live", "reconnecting"),
    ).toBe(false);
  });

  test("resolves recoverable connection warnings once the turn resumes", () => {
    const retrying: CodexAppEvent = {
      kind: "notification",
      method: "error",
      params: {
        error: { message: "Reconnecting... 2/5" },
        willRetry: true,
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-08-27T12:05:15.765Z",
      seq: 20,
    };
    const fallback: CodexAppEvent = {
      kind: "notification",
      method: "warning",
      params: {
        message: "Falling back from WebSockets to HTTPS transport.",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-08-27T12:05:16.000Z",
      seq: 21,
    };
    const resumed: CodexAppEvent = {
      kind: "notification",
      method: "item/agentMessage/delta",
      params: { itemId: "answer", delta: "Recovered" },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-08-27T12:05:17.000Z",
      seq: 22,
    };

    const retryIssue = codexRecoverableIssueFromEvent(retrying);
    const fallbackIssue = codexRecoverableIssueFromEvent(fallback);
    expect(retryIssue).toEqual({
      message: "Reconnecting... 2/5",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(fallbackIssue?.message).toBe(
      "Falling back from WebSockets to HTTPS transport.",
    );
    expect(codexEventResolvesRecoverableIssue(fallbackIssue!, resumed)).toBe(
      true,
    );
    expect(
      codexRecoverableIssueFromEvent({
        ...fallback,
        params: { message: "This model is nearing its context limit." },
      }),
    ).toBeUndefined();
    expect(
      codexRecoverableIssueFromEvent({
        ...retrying,
        params: { error: { message: "The model rejected this request." } },
      }),
    ).toBeUndefined();
    expect(
      withoutResolvedCodexRecoverableIssueMessages(
        [
          {
            id: "retry",
            role: "system",
            turnId: "turn-1",
            blocks: [
              { type: "marker", text: "[Retrying: Reconnecting... 2/5]" },
            ],
          },
          {
            id: "fallback",
            role: "system",
            turnId: "turn-1",
            blocks: [
              {
                type: "marker",
                text: "[Warning: Falling back from WebSockets to HTTPS transport.]",
              },
            ],
          },
          {
            id: "persistent",
            role: "system",
            turnId: "turn-1",
            blocks: [
              {
                type: "marker",
                text: "[Warning: This model is nearing its context limit.]",
              },
            ],
          },
        ],
        fallbackIssue!,
      ).map((message) => message.id),
    ).toEqual(["persistent"]);
  });

  test("reconciles authoritative history after every completed turn", () => {
    expect(
      codexEventRequiresHistoryReconciliation({
        kind: "notification",
        method: "turn/completed",
      }),
    ).toBe(true);
    expect(
      codexEventRequiresHistoryReconciliation({
        kind: "notification",
        method: "item/agentMessage/delta",
      }),
    ).toBe(false);
  });

  test("retains canonical item snapshots and usage while a pane is offscreen", () => {
    // The following turn's snapshots are projected immediately. A deferred
    // completion would appear after them when the pane becomes visible.
    expect(
      codexOffscreenProjectionAction({
        kind: "notification",
        method: "turn/completed",
      }),
    ).toBe("project");
    expect(
      codexOffscreenProjectionAction({
        kind: "notification",
        method: "item/completed",
        params: {},
      }),
    ).toBe("project");
    expect(
      codexOffscreenProjectionAction({
        kind: "notification",
        method: "thread/tokenUsage/updated",
        params: {},
      }),
    ).toBe("project");
    expect(
      codexOffscreenProjectionAction({
        kind: "notification",
        method: "item/agentMessage/delta",
        params: { delta: "partial" },
      }),
    ).toBe("defer");
  });

  test("suppresses replayed deltas only for their completed parallel item", () => {
    const completed = new Set(["item-complete"]);
    const delta = (itemId: string) => ({
      kind: "notification" as const,
      method: "item/agentMessage/delta",
      params: { itemId, delta: "partial" },
    });

    expect(
      codexEventDeltaSupersededByCompletedItem(
        delta("item-complete"),
        completed,
      ),
    ).toBe(true);
    expect(
      codexEventDeltaSupersededByCompletedItem(
        delta("item-still-running"),
        completed,
      ),
    ).toBe(false);
  });

  test("does not attribute a resume-only usage snapshot to an unobserved turn", () => {
    const event = {
      kind: "notification" as const,
      method: "thread/tokenUsage/updated",
      params: { turnId: "turn-old" },
      turnId: "turn-old",
    };
    expect(
      codexUsageEventBelongsToObservedTurn(event, new Set(["turn-live"])),
    ).toBe(false);
    expect(
      codexUsageEventBelongsToObservedTurn(event, new Set(["turn-old"])),
    ).toBe(true);
  });

  test("retains every priced checkpoint from the reported 39-request round", () => {
    const checkpoints = [
      [216578, 8576, 152, 0], [26519, 12160, 134, 0],
      [26941, 26368, 121, 10], [27801, 26752, 163, 26],
      [29581, 27648, 457, 0], [30096, 29440, 134, 10],
      [31608, 29952, 214, 23], [31967, 31488, 91, 0],
      [32279, 31744, 129, 0], [32609, 32128, 237, 18],
      [33683, 32384, 179, 23], [35600, 33536, 230, 37],
      [39209, 35456, 127, 17], [39585, 39040, 301, 15],
      [40395, 39424, 124, 50], [43556, 40192, 34, 13],
      [43613, 43392, 127, 0], [44038, 43392, 129, 36],
      [45693, 43904, 261, 16], [47923, 45568, 359, 28],
      [48306, 47744, 19, 0], [48348, 48128, 127, 0],
      [49703, 48128, 37, 16], [49763, 49536, 173, 0],
      [50136, 49536, 73, 12], [50267, 49920, 32, 11],
      [50322, 50048, 156, 0], [50686, 50176, 34, 13],
      [50743, 50560, 180, 0], [51058, 50560, 111, 90],
      [51192, 50816, 127, 0], [51541, 51072, 30, 9],
      [51594, 51328, 205, 0], [52133, 51456, 401, 0],
      [52755, 51968, 279, 11], [53529, 52608, 173, 68],
      [54193, 53376, 511, 27], [54824, 54016, 84, 14],
      [55299, 54656, 98, 0],
    ] as const;
    const context = { model: "gpt-6-astra" };
    const usageMessages = checkpoints.flatMap(
      ([input, cachedInput, output, reasoningOutput], index) =>
        codexLiveMessagesFromEvent(
          {
            kind: "notification",
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "01a0af36-f879-77b3-8fd9-ac0ac95fa001",
              turnId: "01a0b3e9-6e8f-7891-bf91-dd605ca157e8",
              tokenUsage: {
                last: {
                  inputTokens: input,
                  cachedInputTokens: cachedInput,
                  outputTokens: output,
                  reasoningOutputTokens: reasoningOutput,
                  totalTokens: input + output,
                },
              },
            },
            threadId: "01a0af36-f879-77b3-8fd9-ac0ac95fa001",
            turnId: "01a0b3e9-6e8f-7891-bf91-dd605ca157e8",
            receivedAt: new Date(
              Date.parse("2026-09-18T09:47:08.000Z") + index * 1_000,
            ).toISOString(),
            seq: index + 1,
          },
          context,
        ),
    );
    const items = buildVisualTranscriptItems([
      {
        role: "system",
        timestamp: "2026-09-18T09:46:54.000Z",
        blocks: [{ type: "marker", text: "[Task started]" }],
      },
      {
        role: "user",
        timestamp: "2026-09-18T09:46:55.000Z",
        blocks: [{ type: "text", text: "deploy it" }],
      },
      ...usageMessages,
      {
        role: "assistant",
        timestamp: "2026-09-18T09:58:22.590Z",
        blocks: [{ type: "text", text: "Deployed." }],
      },
      {
        role: "system",
        timestamp: "2026-09-18T09:58:22.636Z",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
    ]);
    const work = items.find((item) => item.kind === "work");
    if (!work || work.kind !== "work") throw new Error("expected work item");
    const overview = visualWorkOverview(
      work,
      buildVisualWorkDisplayEntries(work.entries),
      { model: "gpt-6-astra", now: "2026-09-18T09:58:22.636Z" },
    );

    expect(usageMessages).toHaveLength(39);
    expect(overview.cost.pricedCheckpoints).toBe(39);
    expect(overview.cost.totalUsd).toBeCloseTo(4.520726, 6);
    expect(overview.tokens.input).toBe(1_875_666);
    expect(overview.tokens.cachedInput).toBe(1_618_176);
  });

  test("opens app-server events only for live Codex app read sessions", () => {
    expect(
      codexEventThreadIdForSession({
        agent: "codex",
        mode: "read",
        sessionId: "thread-1",
        liveCodexApp: true,
      }),
    ).toBe("thread-1");
    expect(
      codexEventThreadIdForSession({
        agent: "codex",
        mode: "read",
        sessionId: "historical-codex-jsonl",
        liveCodexApp: false,
      }),
    ).toBeUndefined();
    expect(
      codexEventThreadIdForSession({
        agent: "codex",
        mode: "terminal",
        sessionId: "thread-1",
        liveCodexApp: true,
      }),
    ).toBeUndefined();
  });

  test("classifies live app-server events by visual delivery cost", () => {
    expect(
      codexEventVisualDelivery({
        kind: "notification",
        method: "item/agentMessage/delta",
      }),
    ).toBe("batched-delta");
    expect(
      codexEventVisualDelivery({
        kind: "notification",
        method: "item/commandExecution/outputDelta",
      }),
    ).toBe("batched-delta");
    for (const method of [
      "account/rateLimits/updated",
      "turn/diff/updated",
      "item/reasoning/summaryPartAdded",
      "item/fileChange/patchUpdated",
    ]) {
      expect(codexEventVisualDelivery({ kind: "notification", method })).toBe(
        "ignore",
      );
    }
    expect(
      codexEventVisualDelivery({
        kind: "notification",
        method: "item/completed",
      }),
    ).toBe("immediate");
    expect(
      codexEventVisualDelivery({
        kind: "request",
        method: "item/commandExecution/requestApproval",
      }),
    ).toBe("immediate");
  });

  test("does not retain or dispatch known nonvisual app-server noise", () => {
    const received: string[] = [];
    const off = subscribeCodexEvents(undefined, "t1", {
      onEvent: (entry) => received.push(entry.method),
    });
    FakeEventSource.instances[0]?.emit("codex", {
      ...event("t1", 1),
      method: "turn/diff/updated",
      params: { threadId: "t1", diff: "large cumulative diff" },
    });
    const offReplay = subscribeCodexEvents(undefined, "t1", {
      onEvent: (entry) => received.push(`replay:${entry.method}`),
    });
    expect(received).toEqual([]);
    offReplay();
    off();
  });

  test("does not rebuild an existing tool-use message for every output delta", () => {
    const toolUse = { id: "codex-tool-exec-1" };
    expect(codexOutputDeltaNeedsToolUse([], toolUse)).toBe(true);
    expect(
      codexOutputDeltaNeedsToolUse(
        [
          {
            id: toolUse.id,
            role: "assistant",
            blocks: [
              {
                type: "tool_use",
                toolName: "exec_command",
                toolUseId: "exec-1",
              },
            ],
          },
        ],
        toolUse,
      ),
    ).toBe(false);
  });

  test("runs app-server live work only while the visual body is rendered", () => {
    expect(
      shouldRunCodexAppLiveSurface({
        visualAppSurface: true,
        mode: "read",
        nearViewport: true,
      }),
    ).toBe(true);
    expect(
      shouldRunCodexAppLiveSurface({
        visualAppSurface: true,
        mode: "read",
        nearViewport: false,
      }),
    ).toBe(false);
    expect(
      shouldRunCodexAppLiveSurface({
        visualAppSurface: true,
        mode: "terminal",
        nearViewport: true,
      }),
    ).toBe(false);
    expect(
      shouldRunCodexAppLiveSurface({
        visualAppSurface: false,
        mode: "read",
        nearViewport: true,
      }),
    ).toBe(false);
  });

  test("keeps app-server lifecycle subscribed even when the visual body is offscreen", () => {
    expect(
      shouldSubscribeCodexAppLiveState({
        visualAppSurface: true,
        mode: "read",
      }),
    ).toBe(true);
    expect(
      shouldRunCodexAppLiveSurface({
        visualAppSurface: true,
        mode: "read",
        nearViewport: false,
      }),
    ).toBe(false);
    expect(
      shouldSubscribeCodexAppLiveState({
        visualAppSurface: true,
        mode: "terminal",
      }),
    ).toBe(false);
  });

  test("routes offscreen app-server events to state without rebuilding transcript data", () => {
    const ownership = {
      liveStateActive: true,
      subscribedThreadId: "thread-1",
      eventThreadId: "thread-1",
      currentThreadId: "thread-1",
    };
    expect(
      codexAppEventDeliveryMode({ ...ownership, liveSurfaceActive: false }),
    ).toBe("state-only");
    expect(
      codexAppEventDeliveryMode({ ...ownership, liveSurfaceActive: true }),
    ).toBe("visual");
    expect(
      codexAppEventDeliveryMode({
        ...ownership,
        liveSurfaceActive: true,
        eventThreadId: "thread-2",
      }),
    ).toBe("ignore");
  });

  test("replay suppresses only lifecycle effects already handled offscreen", () => {
    expect(
      codexEventLifecycleHandledStateOnly({
        kind: "notification",
        method: "turn/completed",
      }),
    ).toBe(true);
    expect(
      codexEventLifecycleHandledStateOnly({
        kind: "request",
        method: "item/commandExecution/requestApproval",
      }),
    ).toBe(true);
    expect(
      codexEventLifecycleHandledStateOnly({
        kind: "notification",
        method: "item/completed",
      }),
    ).toBe(false);
  });

  test("keeps live visual panes app-server owned when a transcript source exists", () => {
    expect(
      shouldUseCodexAppHistorySource({
        liveSurfaceActive: true,
        transcriptSource: undefined,
      }),
    ).toBe(true);
    expect(
      shouldUseCodexAppHistorySource({
        liveSurfaceActive: true,
        transcriptSource: "/Users/me/.codex/sessions/thread-1.jsonl",
      }),
    ).toBe(true);
    expect(
      shouldUseCodexAppHistorySource({
        liveSurfaceActive: false,
        transcriptSource: undefined,
      }),
    ).toBe(false);
  });

  test("drops an app-server history response after the pane becomes transcript owned", () => {
    const current = {
      sourceActive: true,
      requestedThreadId: "thread-1",
      requestedCwd: "/repo",
      currentThreadId: "thread-1",
      currentCwd: "/repo",
    };
    expect(shouldApplyCodexAppHistoryResponse(current)).toBe(true);
    expect(
      shouldApplyCodexAppHistoryResponse({
        ...current,
        sourceActive: false,
      }),
    ).toBe(false);
    expect(
      shouldApplyCodexAppHistoryResponse({
        ...current,
        currentThreadId: "thread-2",
      }),
    ).toBe(false);
    expect(
      shouldApplyCodexAppHistoryResponse({
        ...current,
        currentCwd: "/other",
      }),
    ).toBe(false);
  });

  test("drops queued app-server events after live ownership ends", () => {
    const current = {
      sourceActive: true,
      subscribedThreadId: "thread-1",
      eventThreadId: "thread-1" as string | undefined,
      currentThreadId: "thread-1" as string | undefined,
    };
    expect(shouldApplyCodexAppMutation(current)).toBe(true);
    expect(
      shouldApplyCodexAppMutation({ ...current, sourceActive: false }),
    ).toBe(false);
    expect(
      shouldApplyCodexAppMutation({
        ...current,
        currentThreadId: "thread-2",
      }),
    ).toBe(false);
    expect(
      shouldApplyCodexAppMutation({ ...current, eventThreadId: "thread-2" }),
    ).toBe(false);
    expect(
      shouldApplyCodexAppMutation({ ...current, eventThreadId: undefined }),
    ).toBe(true);
  });

  test("loads app-server history once the visual pane has thread, cwd, and synthetic session", () => {
    const key = codexAppHistoryKey("thread-1", "/repo");
    expect(
      shouldLoadCodexAppThreadHistory({
        visualAppSurface: true,
        threadId: "thread-1",
        cwd: "/repo",
        hasSession: true,
        loadedHistoryKey: "",
        loadingHistoryKey: "",
      }),
    ).toBe(true);
    expect(
      shouldLoadCodexAppThreadHistory({
        visualAppSurface: true,
        threadId: "thread-1",
        cwd: "/repo",
        hasSession: true,
        loadedHistoryKey: key,
        loadingHistoryKey: "",
      }),
    ).toBe(false);
    expect(
      shouldLoadCodexAppThreadHistory({
        visualAppSurface: true,
        threadId: "thread-1",
        cwd: "/repo",
        hasSession: true,
        loadedHistoryKey: "",
        loadingHistoryKey: key,
      }),
    ).toBe(false);
    expect(
      shouldLoadCodexAppThreadHistory({
        visualAppSurface: true,
        threadId: "thread-1",
        cwd: "/repo",
        hasSession: true,
        loadedHistoryKey: "",
        loadingHistoryKey: "",
        failedHistoryKey: key,
      }),
    ).toBe(false);
    expect(
      shouldLoadCodexAppThreadHistory({
        visualAppSurface: true,
        threadId: "thread-1",
        cwd: "/repo",
        hasSession: true,
        loadedHistoryKey: "",
        loadingHistoryKey: "",
        failedHistoryKeys: new Set([key]),
      }),
    ).toBe(false);
    expect(
      shouldLoadCodexAppThreadHistory({
        visualAppSurface: false,
        threadId: "thread-1",
        cwd: "/repo",
        hasSession: true,
        loadedHistoryKey: "",
        loadingHistoryKey: "",
      }),
    ).toBe(false);
  });

  test("retries failed app-server history reads with bounded backoff", () => {
    expect(codexAppHistoryRetryDelayMs(1, "socket hang up")).toBe(1_000);
    expect(codexAppHistoryRetryDelayMs(2, "socket hang up")).toBe(2_000);
    expect(codexAppHistoryRetryDelayMs(20, "socket hang up")).toBe(30_000);
    expect(
      codexAppHistoryRetryDelayMs(
        1,
        "thread thread-1 already has an active writer",
      ),
    ).toBe(15_000);
  });

  test("turns app-server history failures into user-facing recovery states", () => {
    expect(
      codexAppHistoryFailureMessage(
        "thread thread-1 already has an active writer",
      ),
    ).toBe("This conversation is currently open elsewhere.");
    expect(codexAppHistoryFailureMessage("socket hang up")).toBe(
      "Couldn't load this conversation.",
    );
    expect(codexAppHistoryFailureMessage("socket hang up", true)).toBe(
      "Couldn't load more of this conversation.",
    );
  });

  test("pages older app-server history from the app-server cursor, not loaded message count", () => {
    expect(CODEX_APP_HISTORY_TURNS_PAGE_SIZE).toBeLessThan(100);
    expect(
      canRequestOlderCodexAppThreadHistory({
        threadId: "thread-1",
        cwd: "/repo",
        nextCursor: "older-page",
      }),
    ).toBe(true);
    expect(
      canRequestOlderCodexAppThreadHistory({
        threadId: "thread-1",
        cwd: "/repo",
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      canRequestOlderCodexAppThreadHistory({
        threadId: undefined,
        cwd: "/repo",
        nextCursor: "older-page",
      }),
    ).toBe(false);
  });

  test("normalizes live command item events into paired tool-use rows", () => {
    const start: CodexAppEvent = {
      kind: "notification",
      method: "item/started",
      params: {
        item: {
          type: "commandExecution",
          id: "call-1",
          command: "/bin/zsh -lc 'rg visual transcript packages/ui/src'",
          cwd: "/repo",
          processId: "123",
          status: "inProgress",
          aggregatedOutput: null,
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };
    const output: CodexAppEvent = {
      kind: "notification",
      method: "item/commandExecution/outputDelta",
      params: { itemId: "call-1", delta: "stdout chunk" },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:01.000Z",
    };

    expect(codexLiveToolUseFromEvent(start)).toEqual({
      id: "codex-tool-call-1",
      toolName: "exec_command",
      toolInput: {
        command: "/bin/zsh -lc 'rg visual transcript packages/ui/src'",
        cwd: "/repo",
      },
      toolUseId: "call-1",
      inputQuality: 3,
    });
    expect(codexLiveToolUseFromEvent(output)).toEqual({
      id: "codex-tool-call-1",
      toolName: "exec_command",
      toolInput: undefined,
      toolUseId: "call-1",
      inputQuality: 0,
    });
    expect(
      codexToolInputQuality(codexLiveToolUseFromEvent(start)?.toolInput),
    ).toBeGreaterThan(
      codexToolInputQuality(codexLiveToolUseFromEvent(output)?.toolInput),
    );
  });

  test("normalizes response-style exec tool calls into command tool rows", () => {
    const start: CodexAppEvent = {
      kind: "notification",
      method: "item/started",
      params: {
        item: {
          type: "function_call",
          id: "call-exec",
          call_id: "call-exec",
          name: "exec",
          arguments: JSON.stringify({
            cmd: "sed -n '1,120p' src/TextureGenerator.js",
            workdir: "/repo",
          }),
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };
    const result: CodexAppEvent = {
      kind: "notification",
      method: "item/completed",
      params: {
        item: {
          type: "function_call_output",
          call_id: "call-exec",
          output:
            "Chunk ID: abc123\nWall time: 0.1234 seconds\nOutput:\nimport three",
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:01.000Z",
    };

    const context = {};
    expect(codexLiveToolUseFromEvent(start, context)).toEqual({
      id: "codex-tool-call-exec",
      toolName: "exec_command",
      toolInput: {
        cmd: "sed -n '1,120p' src/TextureGenerator.js",
        workdir: "/repo",
      },
      toolUseId: "call-exec",
      inputQuality: 3,
    });
    expect(codexLiveToolResultFromEvent(result, context)).toEqual({
      id: "codex-output-call-exec",
      toolName: "exec_command",
      toolUseId: "call-exec",
      text: "Chunk ID: abc123\nWall time: 0.1234 seconds\nOutput:\nimport three",
    });
    expect(
      codexLiveMessagesFromEvent(result, context)[0]?.blocks[0],
    ).toMatchObject({
      type: "tool_result",
      toolName: "exec_command",
      toolUseId: "call-exec",
    });
  });

  test("normalizes live Codex Desktop custom-tool JavaScript wrappers", () => {
    const start: CodexAppEvent = {
      kind: "notification",
      method: "item/started",
      params: {
        item: {
          type: "custom_tool_call",
          id: "call-js-wrapper",
          call_id: "call-js-wrapper",
          name: "exec",
          input:
            'const r = await tools.exec_command({cmd:"npm run check",workdir:"/repo",yield_time_ms:10000,max_output_tokens:12000}); text(r.output);',
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };

    expect(codexLiveToolUseFromEvent(start)).toEqual({
      id: "codex-tool-call-js-wrapper",
      toolName: "exec_command",
      toolInput: {
        cmd: "npm run check",
        workdir: "/repo",
        yield_time_ms: 10000,
        max_output_tokens: 12000,
      },
      toolUseId: "call-js-wrapper",
      inputQuality: 5,
    });
  });

  test("normalizes completed live command item snapshots into tool results", () => {
    const completed: CodexAppEvent = {
      kind: "notification",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "call-1",
          command: "git diff -- packages/ui/src/SessionView.svelte",
          cwd: "/repo",
          status: "completed",
          aggregatedOutput: "diff --git a/packages/ui/src/SessionView.svelte",
          durationMs: 154,
          exitCode: 0,
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:02.000Z",
    };

    expect(codexLiveToolResultFromEvent(completed)).toEqual({
      id: "codex-output-call-1",
      toolName: "exec_command",
      toolUseId: "call-1",
      text: "Exit code: 0\nWall time: 0.1540 seconds\nOutput:\ndiff --git a/packages/ui/src/SessionView.svelte",
    });
  });

  test("a completed live tool keeps its observed start while its result gets the completion time", () => {
    const context = {};
    const item = { type: "commandExecution", id: "timed-read", command: "cat src/example.ts", status: "inProgress" };
    const started: CodexAppEvent = { kind: "notification", method: "item/started", turnId: "turn-timed", receivedAt: "2026-10-14T12:00:02Z", params: { item } };
    codexLiveMessagesFromEvent(started, context);
    const completed: CodexAppEvent = { ...started, method: "item/completed", receivedAt: "2026-10-14T12:00:04Z", params: { item: { ...item, status: "completed", durationMs: 2000, aggregatedOutput: "export const ready = true;" } } };
    const messages = codexLiveMessagesFromEvent(completed, context);
    expect(messages.find(message => message.blocks.some(block => block.type === "tool_use"))?.timestamp).toBe(started.receivedAt);
    expect(messages.find(message => message.blocks.some(block => block.type === "tool_result"))?.timestamp).toBe(completed.receivedAt);
    expect(codexLiveMessagesFromEvent({ ...completed, receivedAt: "2026-10-14T12:00:05Z" }, context).find(message => message.blocks.some(block => block.type === "tool_use"))?.timestamp).toBe(started.receivedAt);
    expect(codexLiveMessagesFromEvent(completed, {}).find(message => message.blocks.some(block => block.type === "tool_use"))?.timestamp).toBe(completed.receivedAt);
  });

  test("tool execution time is scoped to its stream and does not start at approval", () => {
    const context = {};
    const item = { type: "commandExecution", id: "approved-read", command: "cat src/example.ts", status: "inProgress" };
    const approval: CodexAppEvent = { kind: "notification", method: "item/commandExecution/requestApproval", receivedAt: "2026-10-14T12:00:00Z", params: { item } };
    codexLiveMessagesFromEvent(approval, context);
    const started: CodexAppEvent = { ...approval, method: "item/started", receivedAt: "2026-10-14T12:00:02Z" };
    const startedMessages = codexLiveMessagesFromEvent(started, context);
    expect(startedMessages.find(message => message.blocks.some(block => block.type === "tool_use"))?.timestamp).toBe(started.receivedAt);
    const completed: CodexAppEvent = { ...started, method: "item/completed", receivedAt: "2026-10-14T12:00:04Z", params: { item: { ...item, status: "completed", durationMs: 2000 } } };
    expect(codexLiveMessagesFromEvent(completed, context).find(message => message.blocks.some(block => block.type === "tool_use"))?.timestamp).toBe(started.receivedAt);
    expect(codexLiveMessagesFromEvent(completed, {}).find(message => message.blocks.some(block => block.type === "tool_use"))?.timestamp).toBe(completed.receivedAt);
  });

  test("bounds oversized completed command output kept in the live visual model", () => {
    const completed: CodexAppEvent = {
      kind: "notification",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "call-large",
          command: "bun test",
          status: "completed",
          aggregatedOutput: `head:${"x".repeat(CODEX_LIVE_OUTPUT_LIMIT)}:tail`,
          exitCode: 0,
        },
      },
      receivedAt: "2026-09-02T09:00:00.000Z",
    };

    const result = codexLiveToolResultFromEvent(completed);
    expect(result?.text).toHaveLength(CODEX_LIVE_OUTPUT_LIMIT);
    expect(result?.text).toStartWith("Exit code: 0");
    expect(result?.text).toContain("output truncated for display");
    expect(result?.text).toEndWith(":tail");
  });

  test("normalizes unretryable context-window errors into failed turn markers", () => {
    const event: CodexAppEvent = {
      kind: "notification",
      method: "error",
      params: {
        error: {
          message:
            "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
          codexErrorInfo: "contextWindowExceeded",
          additionalDetails: null,
        },
        willRetry: false,
        threadId: "thread-1",
        turnId: "turn-1",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-30T04:22:46.776Z",
    };

    expect(codexLiveMarkerFromEvent(event)).toEqual({
      id: "codex-marker-turn-1",
      text: "[Turn failed: Context window exceeded]",
    });
  });

  test("normalizes live app-server compaction events into context markers", () => {
    const event: CodexAppEvent = {
      kind: "notification",
      method: "context_compacted",
      params: {
        type: "context_compacted",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-30T04:22:46.776Z",
      seq: 42,
    };

    expect(codexLiveMarkerFromEvent(event)).toEqual({
      id: "codex-marker-turn-1-context-42",
      text: "[Context compacted]",
    });
    expect(codexLiveMessagesFromEvent(event)).toEqual([
      {
        id: "codex-marker-turn-1-context-42",
        role: "system",
        timestamp: "2026-06-30T04:22:46.776Z",
        turnId: "turn-1",
        blocks: [{ type: "marker", text: "[Context compacted]" }],
      },
    ]);
  });

  test("normalizes the recorded item/completed compaction shape exactly once", () => {
    const context = {};
    const started: CodexAppEvent = {
      kind: "notification",
      method: "item/started",
      params: {
        item: { type: "contextCompaction", id: "compact-1" },
        threadId: "thread-1",
        turnId: "turn-1",
        startedAtMs: 1_787_865_324_462,
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-08-27T21:15:24.466Z",
      seq: 544,
    };
    const completed: CodexAppEvent = {
      ...started,
      method: "item/completed",
      params: {
        item: { type: "contextCompaction", id: "compact-1" },
        threadId: "thread-1",
        turnId: "turn-1",
        completedAtMs: 1_787_865_411_869,
      },
      receivedAt: "2026-08-27T21:16:51.870Z",
      seq: 547,
    };

    expect(codexLiveMessagesFromEvent(started, context)).toEqual([]);
    expect(codexLiveMessagesFromEvent(completed, context)).toEqual([
      {
        id: "codex-marker-compact-1",
        role: "system",
        timestamp: "2026-08-27T21:16:51.869Z",
        turnId: "turn-1",
        blocks: [{
          type: "marker",
          text: "[Context compacted]",
          compaction: { durationMs: 87_407 },
        }],
      },
    ]);
    expect(
      codexLiveMessagesEndTurn(codexLiveMessagesFromEvent(completed)),
    ).toBe(false);
  });

  test("keeps measured compaction details when rebuilding app-server history", () => {
    const messages = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [
        {
          id: "usage-before",
          type: "tokenUsage",
          tokenUsage: { last: {
            totalTokens: 230_202,
            inputTokens: 229_998,
            outputTokens: 204,
          } },
        },
        {
          id: "compact-1",
          type: "contextCompaction",
          startedAtMs: 1_787_865_324_462,
          completedAtMs: 1_787_865_411_869,
        },
        {
          id: "usage-after",
          type: "tokenUsage",
          tokenUsage: { last: {
            totalTokens: 15_309,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          } },
        },
      ] }],
    });

    expect(messages.find((message) => message.id === "codex-marker-compact-1")?.blocks)
      .toEqual([{
        type: "marker",
        text: "[Context compacted]",
        compaction: {
          beforeTokens: 230_202,
          afterTokens: 15_309,
          durationMs: 87_407,
        },
      }]);
  });

  test("updates a live compaction marker with before and after context sizes", () => {
    const context = {};
    const tokenEvent = (seq: number, last: Record<string, number>): CodexAppEvent => ({
      kind: "notification",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        tokenUsage: {
          last,
          total: {
            totalTokens: 9_843_531,
            inputTokens: 9_802_403,
            outputTokens: 41_128,
          },
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: `2026-08-27T21:16:${seq}.000Z`,
      seq,
    });
    codexLiveMessagesFromEvent(tokenEvent(1, {
      totalTokens: 230_202,
      inputTokens: 229_998,
      outputTokens: 204,
    }), context);
    codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        item: { type: "contextCompaction", id: "compact-1" },
        startedAtMs: 1_787_865_361_000,
      },
      receivedAt: "2026-08-27T21:16:01.000Z",
      seq: 2,
    }, context);
    codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        item: { type: "contextCompaction", id: "compact-1" },
        completedAtMs: 1_787_865_363_500,
      },
      receivedAt: "2026-08-27T21:16:03.500Z",
      seq: 3,
    }, context);
    expect(codexLiveMessagesFromEvent(tokenEvent(4, {
      totalTokens: 15_309,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    }), context)).toEqual([{
      id: "codex-marker-compact-1",
      role: "system",
      timestamp: "2026-08-27T21:16:03.500Z",
      turnId: "turn-1",
      blocks: [{
        type: "marker",
        text: "[Context compacted]",
        compaction: {
          beforeTokens: 230_202,
          afterTokens: 15_309,
          durationMs: 2_500,
        },
      }],
    }]);
  });

  test("keeps retrying errors and warnings visible without ending the turn", () => {
    const retrying: CodexAppEvent = {
      kind: "notification",
      method: "error",
      params: {
        error: {
          message: "Reconnecting... 2/5",
          codexErrorInfo: {
            responseStreamDisconnected: { httpStatusCode: null },
          },
        },
        willRetry: true,
        threadId: "thread-1",
        turnId: "turn-1",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-08-27T12:05:15.765Z",
      seq: 20,
    };
    const warning: CodexAppEvent = {
      kind: "notification",
      method: "warning",
      params: {
        threadId: "thread-1",
        message:
          "Falling back from WebSockets to HTTPS transport. stream disconnected before completion",
      },
      threadId: "thread-1",
      receivedAt: "2026-08-27T12:05:38.537Z",
      seq: 24,
    };

    expect(codexLiveMessagesFromEvent(retrying)[0]?.blocks).toEqual([
      { type: "marker", text: "[Retrying: Reconnecting... 2/5]" },
    ]);
    expect(codexLiveMessagesFromEvent(warning)[0]?.blocks).toEqual([
      {
        type: "marker",
        text: "[Warning: Falling back from WebSockets to HTTPS transport. stream disconnected before completion]",
      },
    ]);
    expect(codexLiveMessagesEndTurn(codexLiveMessagesFromEvent(retrying))).toBe(
      false,
    );
    expect(codexLiveMessagesEndTurn(codexLiveMessagesFromEvent(warning))).toBe(
      false,
    );
  });

  test("does not count a live post-compaction context snapshot as new tokens", () => {
    const context = {};
    const tokenEvent = (
      seq: number,
      last: Record<string, number>,
      total: Record<string, number>,
    ): CodexAppEvent => ({
      kind: "notification",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        tokenUsage: { last, total, modelContextWindow: 258_400 },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: `2026-08-27T21:16:${seq}.000Z`,
      seq,
    });
    const cumulative = {
      totalTokens: 9_843_531,
      inputTokens: 9_802_403,
      cachedInputTokens: 8_000_000,
      outputTokens: 41_128,
      reasoningOutputTokens: 18_943,
    };

    expect(
      codexLiveMessagesFromEvent(
        tokenEvent(
          1,
          {
            totalTokens: 230_202,
            inputTokens: 229_998,
            cachedInputTokens: 220_000,
            outputTokens: 204,
            reasoningOutputTokens: 30,
          },
          cumulative,
        ),
        context,
      ),
    ).toHaveLength(1);
    expect(
      codexLiveMessagesFromEvent(
        tokenEvent(
          2,
          {
            totalTokens: 15_309,
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          cumulative,
        ),
        context,
      ),
    ).toEqual([]);
  });

  test("keeps completed commands with empty output visible", () => {
    const messages = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-1",
          items: [
            {
              id: "call-empty",
              type: "commandExecution",
              command: "git diff --check",
              status: "completed",
              aggregatedOutput: "",
              durationMs: 12,
              exitCode: 0,
            },
          ],
        },
      ],
    });

    expect(messages.at(-1)).toEqual({
      id: "codex-output-call-empty",
      role: "tool",
      timestamp: undefined,
      turnId: "turn-1",
      blocks: [
        {
          type: "tool_result",
          toolName: "exec_command",
          toolUseId: "call-empty",
          text: "Exit code: 0\nWall time: 0.0120 seconds\nOutput:\n",
        },
      ],
    });
  });

  test("keeps immediately completed commands visible without timing fields", () => {
    const completed: CodexAppEvent = {
      kind: "notification",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "call-immediate",
          command: "true",
          cwd: "/repo",
          status: "completed",
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:02.000Z",
    };

    expect(codexLiveToolResultFromEvent(completed)).toEqual({
      id: "codex-output-call-immediate",
      toolName: "exec_command",
      toolUseId: "call-immediate",
      text: "Exit code: 0\nWall time: 0.0000 seconds\nOutput:\n",
    });
  });

  test("normalizes command approval request payloads as command input", () => {
    const request: CodexAppEvent = {
      kind: "request",
      id: 99,
      method: "item/commandExecution/requestApproval",
      params: {
        itemId: "call-2",
        command: "bun test",
        cwd: "/repo",
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };

    expect(codexLiveToolUseFromEvent(request)).toEqual({
      id: "codex-tool-call-2",
      toolName: "exec_command",
      toolInput: {
        command: "bun test",
        cwd: "/repo",
      },
      toolUseId: "call-2",
      inputQuality: 3,
    });
  });

  test("normalizes live dynamic tool-call requests before item snapshots arrive", () => {
    const request: CodexAppEvent = {
      kind: "request",
      id: 101,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-logs",
        namespace: null,
        tool: "write_stdin",
        arguments: {
          session_id: 55249,
          chars: "",
          yield_time_ms: 5000,
          max_output_tokens: 8000,
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };

    expect(codexLiveToolUseFromEvent(request)).toEqual({
      id: "codex-tool-call-logs",
      toolName: "write_stdin",
      toolInput: {
        session_id: 55249,
        chars: "",
        yield_time_ms: 5000,
        max_output_tokens: 8000,
      },
      toolUseId: "call-logs",
      inputQuality: 3,
    });
    expect(codexLiveMessagesFromEvent(request)).toEqual([
      {
        id: "codex-tool-call-logs",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_use",
            toolName: "write_stdin",
            toolInput: {
              session_id: 55249,
              chars: "",
              yield_time_ms: 5000,
              max_output_tokens: 8000,
            },
            toolUseId: "call-logs",
          },
        ],
      },
    ]);
  });

  test("preserves command approval metadata on live command items", () => {
    const event: CodexAppEvent = {
      kind: "notification",
      method: "item/started",
      params: {
        itemId: "call-approved",
        item: {
          id: "call-approved",
          type: "commandExecution",
          command: "git status --short",
          cwd: "/repo",
          approvalPolicy: "on-request",
          approvalDecision: "approved",
          sandboxPolicy: { type: "workspace-write" },
        },
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };

    expect(codexLiveToolUseFromEvent(event)).toMatchObject({
      toolName: "exec_command",
      toolUseId: "call-approved",
      approvalPolicy: "on-request",
      approvalDecision: "approved",
      sandboxPolicy: "workspace-write",
    });
  });

  test("normalizes live file-change events without dropping the patch payload", () => {
    const event: CodexAppEvent = {
      kind: "notification",
      method: "item/fileChange/patchUpdated",
      params: {
        itemId: "patch-1",
        changes: [{ path: "packages/ui/src/SessionView.svelte" }],
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };

    expect(codexLiveToolUseFromEvent(event)).toEqual({
      id: "codex-file-patch-1",
      toolName: "file change",
      toolInput: [{ path: "packages/ui/src/SessionView.svelte" }],
      toolUseId: "patch-1",
      inputQuality: 1,
    });
  });

  test("normalizes live view_image tool events into visible media", () => {
    const event: CodexAppEvent = {
      kind: "notification",
      method: "item/started",
      params: {
        item: {
          id: "view-1",
          type: "dynamicToolCall",
          tool: "view_image",
          arguments: JSON.stringify({
            path: "/tmp/asset-preview.png",
            detail: "high",
          }),
        },
        threadId: "thread-1",
        turnId: "turn-1",
      },
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    };

    expect(codexLiveToolUseFromEvent(event)).toEqual({
      id: "codex-tool-view-1",
      toolName: "view_image",
      toolInput: {
        path: "/tmp/asset-preview.png",
        detail: "high",
      },
      toolUseId: "view-1",
      inputQuality: 2,
      mediaBlock: {
        type: "media",
        mediaKind: "image",
        path: "/tmp/asset-preview.png",
        title: "asset-preview.png",
        alt: "asset-preview.png",
      },
    });
  });

  test("normalizes app-server thread/read turns into visual transcript messages", () => {
    const messages = codexAppHistoryMessagesFromThread({
      id: "thread-1",
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          status: "completed",
          itemsView: "full",
          items: [
            {
              id: "user-1",
              type: "userMessage",
              content: [
                { type: "localImage", path: "/tmp/input.png" },
                { type: "text", text: "please inspect this" },
              ],
            },
            {
              id: "call-1",
              type: "commandExecution",
              command: "rg visual packages/ui/src",
              cwd: "/repo",
              commandActions: [],
              status: "completed",
              aggregatedOutput: "packages/ui/src/SessionView.svelte",
              durationMs: 42,
              exitCode: 0,
            },
            {
              id: "agent-1",
              type: "agentMessage",
              text: "Found it.",
            },
          ],
        },
      ],
    });

    expect(messages).toEqual([
      {
        id: "codex-user-user-1",
        role: "user",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "media",
            mediaKind: "image",
            path: "/tmp/input.png",
            title: "Image",
            alt: "Image",
          },
          { type: "text", text: "please inspect this" },
        ],
      },
      {
        id: "codex-tool-call-1",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_use",
            toolName: "exec_command",
            toolInput: {
              command: "rg visual packages/ui/src",
              cwd: "/repo",
              commandActions: [],
            },
            toolUseId: "call-1",
          },
        ],
      },
      {
        id: "codex-output-call-1",
        role: "tool",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_result",
            toolName: "exec_command",
            toolUseId: "call-1",
            text: "Exit code: 0\nWall time: 0.0420 seconds\nOutput:\npackages/ui/src/SessionView.svelte",
          },
        ],
      },
      {
        id: "codex-agent-agent-1",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [{ type: "text", text: "Found it." }],
      },
      {
        id: "codex-turn-complete-turn-1",
        turnId: "turn-1",
        role: "system",
        timestamp: undefined,
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
    ]);
  });

  test("normalizes live app-server user items before the response arrives", () => {
    const messages = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "user-1",
          type: "userMessage",
          content: [{ type: "text", text: "just answer" }],
        },
      },
      turnId: "turn-1",
      receivedAt: "2026-09-23T07:56:52.190Z",
    });

    expect(messages).toEqual([
      {
        id: "codex-user-user-1",
        role: "user",
        timestamp: "2026-09-23T07:56:52.190Z",
        turnId: "turn-1",
        blocks: [{ type: "text", text: "just answer" }],
      },
    ]);
  });

  test("normalizes structured app-server reasoning summaries into thinking text", () => {
    const messages = codexAppHistoryMessagesFromThread({
      id: "thread-1",
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          items: [
            {
              id: "reasoning-1",
              type: "reasoning",
              summary: [
                {
                  type: "summary_text",
                  text: "**Refactoring narration fragment projection for cut mode**",
                },
                {
                  type: "summary_text",
                  text: "**Verifying fragment merging and render order**",
                },
              ],
            },
          ],
        },
      ],
    });

    expect(messages).toEqual([
      {
        id: "codex-plan-reasoning-1",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "thinking",
            text: "**Refactoring narration fragment projection for cut mode**\n\n**Verifying fragment merging and render order**",
          },
        ],
      },
    ]);
  });

  test("normalizes app-server paged turns from newest-first to chronological messages", () => {
    const messages = codexAppHistoryMessagesFromTurnPage({
      id: "thread-1",
      turns: [
        {
          id: "turn-newer",
          startedAt: 1782122460,
          items: [
            {
              id: "user-newer",
              type: "userMessage",
              content: [{ type: "text", text: "newer turn" }],
            },
          ],
        },
        {
          id: "turn-older",
          startedAt: 1782122400,
          items: [
            {
              id: "user-older",
              type: "userMessage",
              content: [{ type: "text", text: "older turn" }],
            },
          ],
        },
      ],
    });

    expect(messages.map((message) => message.id)).toEqual([
      "codex-user-user-older",
      "codex-user-user-newer",
    ]);
    expect(messages.map((message) => message.turnId)).toEqual([
      "turn-older",
      "turn-newer",
    ]);
  });

  test("keeps later user messages in one app-server turn as steering", () => {
    const messages = codexAppHistoryMessagesFromThread({
      id: "thread-1",
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          status: "inProgress",
          items: [
            {
              id: "user-1",
              type: "userMessage",
              content: [{ type: "text", text: "build the feature" }],
            },
            {
              id: "agent-1",
              type: "agentMessage",
              text: "I’m implementing it.",
            },
            {
              id: "user-2",
              type: "userMessage",
              content: [{ type: "text", text: "keep the API compatible" }],
            },
            {
              id: "agent-2",
              type: "agentMessage",
              text: "I’ll preserve the API.",
            },
          ],
        },
      ],
    });

    expect(
      messages
        .filter((message) => message.role === "user")
        .map((message) => message.intent),
    ).toEqual([undefined, "steer"]);

    const items = buildVisualTranscriptItems(messages, { active: true });
    expect(items.map((item) => item.kind)).toEqual(["message", "work"]);
    expect(items[1]?.kind === "work" ? visualWorkSummary(items[1].entries) : null)
      .toMatchObject({ steerings: 1 });
  });

  test("uses canonical steering identity when resuming midway through a turn", () => {
    const context = {};
    const steer = {
      id: "user-steer",
      type: "userMessage",
      content: [{ type: "text", text: "keep the API compatible" }],
    };
    // On reconnect, this item can arrive before the history page containing
    // the original turn-opening message. It initially looks like turn input.
    const live = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "item/completed",
        threadId: "thread",
        turnId: "turn",
        receivedAt: "2026-10-08T10:00:02.000Z",
        params: { item: steer },
      },
      context,
    );
    const history = codexAppHistoryMessagesFromThread(
      {
        turns: [
          {
            id: "turn",
            startedAt: 1791453600,
            items: [
              {
                id: "user-first",
                type: "userMessage",
                content: [{ type: "text", text: "build it" }],
              },
              steer,
            ],
          },
        ],
      },
      context,
    );
    const merged = reconcileCodexAppHistoryMessages(history, live, live, {
      preserveLiveProjection: true,
    });
    expect(merged.map(message => message.intent)).toEqual([undefined, "steer"]);
    expect(merged[1]?.timestamp).toBe(live[0]?.timestamp);
  });

  test("keeps prior live turns before a disjoint latest app-server page", () => {
    const older = {
      id: "old",
      turnId: "old-turn",
      timestamp: "2026-10-08T09:00:00.000Z",
      blocks: [{ type: "text", text: "old answer" }],
    };
    const latest = {
      id: "new",
      turnId: "new-turn",
      timestamp: "2026-10-08T10:00:00.000Z",
      blocks: [{ type: "text", text: "new answer" }],
    };
    expect(
      reconcileCodexAppHistoryMessages([latest], [older], [older], {
        preserveLiveProjection: true,
      }),
    ).toEqual([older, latest]);
    expect(mergeCodexAppHistoryMessages([older], [latest])).toEqual([older, latest]);
  });

  test("keeps live user item snapshots classified across a steer", () => {
    const context = {};
    const event = (id: string, text: string, method: "item/started" | "item/completed") =>
      codexLiveMessagesFromEvent(
        {
          kind: "notification",
          method,
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id,
              type: "userMessage",
              content: [{ type: "text", text }],
            },
          },
          threadId: "thread-1",
          turnId: "turn-1",
          receivedAt: "2026-06-22T10:00:00.000Z",
        },
        context,
      );

    expect(event("user-1", "build the feature", "item/started")[0]?.intent)
      .toBeUndefined();
    expect(event("user-1", "build the feature", "item/completed")[0]?.intent)
      .toBeUndefined();
    expect(event("user-2", "keep the API compatible", "item/started")[0]?.intent)
      .toBe("steer");
    expect(event("user-2", "keep the API compatible", "item/completed")[0]?.intent)
      .toBe("steer");
  });

  test("prepends older app-server turn pages without dropping live/newer rows", () => {
    const newer = codexAppHistoryMessagesFromTurnPage({
      turns: [
        {
          id: "turn-newer",
          startedAt: 1782122460,
          items: [
            {
              id: "user-newer",
              type: "userMessage",
              content: [{ type: "text", text: "newer turn" }],
            },
          ],
        },
      ],
    });
    const older = codexAppHistoryMessagesFromTurnPage({
      turns: [
        {
          id: "turn-older",
          startedAt: 1782122400,
          items: [
            {
              id: "user-older",
              type: "userMessage",
              content: [{ type: "text", text: "older turn" }],
            },
          ],
        },
      ],
    });
    const liveTail = {
      id: "live-tail",
      role: "assistant" as const,
      blocks: [{ type: "text" as const, text: "still running" }],
    };

    const merged = mergeCodexAppHistoryMessages(older, [...newer, liveTail]);

    expect(merged.map((message) => message.id)).toEqual([
      "codex-user-user-older",
      "codex-user-user-newer",
      "live-tail",
    ]);
  });

  test("normalizes completed app-server history and live item snapshots to the same visual contract", () => {
    const timestamp = "2026-06-22T10:00:00.000Z";
    const commandItem = {
      id: "call-1",
      type: "commandExecution",
      command: "rg visual packages/ui/src",
      cwd: "/repo",
      commandActions: [],
      status: "completed",
      aggregatedOutput: "packages/ui/src/SessionView.svelte",
      durationMs: 42,
      exitCode: 0,
      approvalPolicy: "on-request",
      approvalDecision: "approved",
      sandboxPolicy: { type: "workspace-write" },
    };
    const history = codexAppHistoryMessagesFromThread({
      id: "thread-1",
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          status: "completed",
          itemsView: "full",
          items: [commandItem],
        },
      ],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        item: commandItem,
        threadId: "thread-1",
        turnId: "turn-1",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: timestamp,
    });

    expect(live).toEqual(history.slice(0, -1));
    const completion = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "turn/completed",
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: timestamp,
      params: { turn: { id: "turn-1", status: "completed" } },
    });
    expect(completion).toEqual([{ ...history.at(-1), timestamp }]);
    expect(
      mergeCodexAppHistoryMessages(history, [...live, ...completion]),
    ).toEqual([...live, ...completion]);

    const user = {
      id: "codex-user-user-1",
      role: "user" as const,
      timestamp,
      blocks: [{ type: "text" as const, text: "please inspect this" }],
    };
    const response = {
      id: "codex-agent-agent-1",
      role: "assistant" as const,
      timestamp,
      blocks: [{ type: "text" as const, text: "Found it." }],
    };

    expect(
      visualContract(
        buildVisualTranscriptItems([user, ...live, response, ...completion]),
      ),
    ).toEqual(
      visualContract(
        buildVisualTranscriptItems([
          user,
          ...history.slice(0, -1),
          response,
          history.at(-1)!,
        ]),
      ),
    );
  });

  test("recovers a completed agent message from its authoritative item snapshot", () => {
    const timestamp = "2026-09-18T09:52:49.693Z";
    const agentItem = {
      type: "agentMessage",
      id: "msg_0a80c9a532d980e1016aad09ebe9e887d2b86bfb79f9b68362",
      text: "Committed as `d9ee944` on `main`. Working tree clean.",
      phase: "final_answer",
      delivery: null,
      questions: null,
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [agentItem] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        item: agentItem,
        threadId: "thread-1",
        turnId: "turn-1",
        completedAtMs: 1_789_725_169_692,
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: timestamp,
    });

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    expect(live).toEqual([
      {
        id: `codex-agent-${agentItem.id}`,
        role: "assistant",
        timestamp: "2026-09-18T09:52:49.692Z",
        turnId: "turn-1",
        blocks: [{ type: "text", text: agentItem.text }],
      },
    ]);
  });

  test("live user-message envelopes retain their inter-agent identity", () => {
    const messages = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [{
      id: "delivery", type: "userMessage", content: [{ type: "inputText", text:
        "Message Type: MESSAGE\nSender: /root/reviewer\nPayload:\nReview finished." }],
    }] }] });
    expect(messages[0]?.role).toBe("assistant");
    expect(messages[0]?.blocks[0]).toMatchObject({ type: "subagent", subagentNickname: "reviewer", subagentResult: "Review finished." });
  });

  test("live cumulative checkpoints do not repeatedly charge last usage", () => {
    const context = {};
    const ingest = (input: number) => codexLiveMessagesFromEvent({
      kind: "notification", method: "thread/tokenUsage/updated", receivedAt: "2026-10-14T12:00:00Z", turnId: "turn",
      params: { turnId: "turn", tokenUsage: {
        last: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10, totalTokens: 110 },
        total: { inputTokens: input, cachedInputTokens: input * .8, outputTokens: input * .1, totalTokens: input * 1.1 },
      } },
    }, context);
    expect(ingest(100)[0]?.tokenUsage?.input).toBe(100);
    expect(ingest(100).filter((message) => message.tokenUsage)).toEqual([]);
    expect(ingest(300)[0]?.tokenUsage).toMatchObject({ input: 200, cachedInput: 160, output: 20 });
  });

  test("history seeds the live usage baseline without rewinding it on an older page", () => {
    const context = {};
    const usage = (input: number) => ({ inputTokens: input, outputTokens: input / 10 });
    const history = (input: number) => codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [
      { id: `usage-${input}`, type: "tokenUsage", tokenUsage: { last: usage(100), total: usage(input) } },
    ] }] }, context);
    const live = (input: number) => codexLiveMessagesFromEvent({ kind: "notification", method: "thread/tokenUsage/updated", turnId: "turn",
      receivedAt: "2026-10-14T12:00:00Z", params: { tokenUsage: { last: usage(100), total: usage(input) } },
    }, context).filter(message => message.tokenUsage);
    expect(history(1000)[0]?.tokenUsage?.input).toBe(100);
    expect(live(1000)).toEqual([]);
    expect(live(1300)[0]?.tokenUsage?.input).toBe(300);
    history(500);
    expect(live(1400)[0]?.tokenUsage?.input).toBe(100);
  });

  test("agent deliveries do not make the first human request steering in history or live", () => {
    const items = [
      { id: "delivery", type: "userMessage", content: [{ type: "text", text:
        "Message Type: NEW_TASK\nTask name: /root/reviewer\nSender: /root\nPayload:\nReview it." }] },
      { id: "human", type: "userMessage", content: [{ type: "text", text: "Check the API too." }] },
      { id: "steer", type: "userMessage", content: [{ type: "text", text: "Keep compatibility." }] },
    ];
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items }] });
    const context = {};
    const live = items.flatMap(item => codexLiveMessagesFromEvent({
      kind: "notification", method: "item/completed", turnId: "turn",
      params: { turnId: "turn", item }, receivedAt: "2026-10-14T12:00:00Z",
    }, context));
    for (const messages of [history, live]) {
      expect(messages.map(message => message.role)).toEqual(["assistant", "user", "user"]);
      expect(messages.map(message => message.intent)).toEqual([undefined, undefined, "steer"]);
      expect(messages[0]?.blocks[0]?.subagentIsParent).toBe(true);
    }
    const resumed = {};
    codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: items.slice(0, 1) }] }, resumed);
    const firstHuman = codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
      params: { turnId: "turn", item: items[1] }, receivedAt: "2026-10-14T12:00:00Z",
    }, resumed);
    expect(firstHuman[0]?.intent).toBeUndefined();
  });

  test("human requests quoting delivery envelopes keep human boundaries in history and live", () => {
    const text = "Explain this notification:\nMessage Type: MESSAGE\nSender: /root/reviewer\nPayload:\nReview finished.";
    const item = { id: "human", type: "userMessage", content: [{ type: "text", text }] };
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item] }] });
    const live = codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-10-14T12:00:00Z", params: { item },
    });
    for (const messages of [history, live]) {
      expect(messages[0]?.role).toBe("user");
      expect(messages[0]?.blocks).toEqual([{ type: "text", text }]);
    }
  });

  test("multipart agent input and attachments retain agent identity in history and live", () => {
    const header = "Message Type: NEW_TASK\nTask name: /root/reviewer\nSender: /root\nPayload:\n";
    for (const parts of [[header, "Review the image."], [header + "Review the image."], [...header, ..."Review the image."]]) {
      const items = [
        { id: "delivery", type: "userMessage", content: [...parts.map(text => ({ type: "inputText", text })), { type: "image", url: "https://example.com/review.png" }] },
        { id: "human", type: "userMessage", content: [{ type: "inputText", text: "Explain this notification:\n" }, { type: "inputText", text: header + "Review the image." }] },
      ];
      const context = {};
      const live = items.flatMap(item => codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
        receivedAt: "2026-10-14T12:00:00Z", params: { item },
      }, context));
      const history = codexAppHistoryMessagesFromTurnPage({ turns: [{ id: "turn", items }] });
      for (const messages of [live, history]) {
        expect(messages.map(message => message.role)).toEqual(["assistant", "user"]);
        expect(messages.map(message => message.intent)).toEqual([undefined, undefined]);
        expect(messages[0]?.blocks).toHaveLength(2);
        expect(messages[0]?.blocks.find(block => block.type === "subagent")?.subagentMessage).toBe("Review the image.");
        expect(messages[0]?.blocks.find(block => block.type === "media")?.mediaKind).toBe("image");
        expect(messages[1]?.blocks).toEqual([{ type: "text", text: "Explain this notification:\n" + header + "Review the image." }]);
      }
    }
  });

  test("item usage keeps one identity when live completion is reconciled with history", () => {
    const item = { id: "usage-1", type: "tokenUsage", tokenUsage: {
      last: { inputTokens: 100, outputTokens: 10 }, total: { inputTokens: 100, outputTokens: 10 },
    } };
    const context = {};
    const live = codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-10-14T12:00:00Z", params: { item },
    }, context);
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item] }] }, context);
    const merged = reconcileCodexAppHistoryMessages(history, live, live, { preserveLiveProjection: true });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.tokenUsage).toMatchObject({ input: 100, output: 10 });
    expect(merged[0]?.timestamp).toBe("2026-10-14T12:00:00Z");
  });

  test("usage item snapshots replace their earlier amount without losing progress", () => {
    for (const withTotal of [true, false]) {
      const context = {};
      const event = (input: number, method: "item/started" | "item/completed") => codexLiveMessagesFromEvent({
        kind: "notification", method, turnId: "turn", receivedAt: "2026-10-14T12:00:00Z",
        params: { item: { id: "usage-1", type: "tokenUsage", tokenUsage: {
          last: { inputTokens: input, outputTokens: input / 10 },
          ...(withTotal ? { total: { inputTokens: input, outputTokens: input / 10 } } : {}),
        } } },
      }, context);
      const started = event(100, "item/started");
      const completed = event(150, "item/completed");
      const merged = mergeCodexAppHistoryMessages(completed, started);
      expect(merged).toHaveLength(1);
      expect(completed[0]?.tokenUsage).toMatchObject({ input: 150, output: 15 });
      expect(merged[0]?.tokenUsage).toMatchObject({ input: 150, output: 15 });
    }
  });

  test("a usage item resumed from history retains its previous amount on live completion", () => {
    const context = {};
    const item = (input: number) => ({ id: "usage-1", type: "tokenUsage", tokenUsage: {
      last: { inputTokens: input, outputTokens: input / 10 }, total: { inputTokens: input, outputTokens: input / 10 },
    } });
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item(100)] }] }, context);
    const completed = codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-10-14T12:00:00Z", params: { item: item(150) },
    }, context);
    expect(completed[0]?.tokenUsage).toMatchObject({ input: 150, output: 15 });
    expect(mergeCodexAppHistoryMessages(history, completed)).toHaveLength(1);
  });

  test("refreshed canonical usage advances live checkpoints and item ownership without rebilling", () => {
    for (const nextIsItem of [false, true]) {
      const context = {};
      const usage = (input: number) => ({ inputTokens: input, cachedInputTokens: input / 2, outputTokens: input / 10 });
      const item = (input: number) => ({ id: "usage-1", type: "tokenUsage", tokenUsage: { last: usage(input), total: usage(input) } });
      const history = (input: number) => codexAppHistoryMessagesFromTurnPage({ turns: [{ id: "turn", items: [item(input)] }] }, context);
      const initial = history(100);
      const refreshed = reconcileCodexAppHistoryMessages(history(200), initial, initial, { preserveLiveProjection: true });
      const live = codexLiveMessagesFromEvent({ kind: "notification", method: nextIsItem ? "item/completed" : "thread/tokenUsage/updated", turnId: "turn",
        receivedAt: "2026-10-14T12:00:00Z", params: nextIsItem ? { item: item(250) } : { tokenUsage: item(250).tokenUsage },
      }, context);
      const projected = mergeCodexAppHistoryMessages(refreshed, live);
      expect(projected.reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(250);
      expect(projected.reduce((sum, message) => sum + (message.tokenUsage?.cachedInput ?? 0), 0)).toBe(125);
      expect(projected.reduce((sum, message) => sum + (message.tokenUsage?.output ?? 0), 0)).toBe(25);
      expect(live[0]?.tokenUsage?.input).toBe(nextIsItem ? 250 : 50);
    }
  });

  test("refresh ownership follows an anchored reset epoch and cannot rewind newer live usage", () => {
    const context = {};
    const usage = (input: number) => ({ inputTokens: input, outputTokens: 0 });
    const item = (input: number) => ({ id: "usage-1", type: "tokenUsage", tokenUsage: { last: usage(input), total: usage(input) } });
    const live = (input: number, seq: number, asItem = false) => codexLiveMessagesFromEvent({ kind: "notification",
      method: asItem ? "item/completed" : "thread/tokenUsage/updated", turnId: "turn", seq,
      receivedAt: "2026-10-14T12:00:00Z", params: asItem ? { item: item(input) } : { tokenUsage: item(input).tokenUsage },
    }, context);
    const history = (input: number) => codexAppHistoryMessagesFromTurnPage({ turns: [{ id: "turn", items: [item(input)] }] }, context);
    const initial = [...live(500, 1), ...live(0, 2), ...live(100, 3, true)];
    const refreshed = reconcileCodexAppHistoryMessages(history(200), initial, initial, { preserveLiveProjection: true });
    const extra = live(250, 4);
    expect(extra[0]?.tokenUsage?.input).toBe(50);
    const projected = mergeCodexAppHistoryMessages(refreshed, [...initial, ...extra]);
    expect(projected.reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(750);
    history(150);
    expect(live(300, 5)[0]?.tokenUsage?.input).toBe(50);
    expect(live(350, 6, true)[0]?.tokenUsage?.input).toBe(250);
  });

  test("a stale refresh updates item ownership without rewinding intervening live or pre-reset work", () => {
    const context = {};
    const item = (id: string, input: number) => ({ id, type: "tokenUsage", tokenUsage: {
      last: { inputTokens: input }, total: { inputTokens: input },
    } });
    const history = (id: string, input: number) => codexAppHistoryMessagesFromTurnPage({ turns: [{ id: "turn", items: [item(id, input)] }] }, context);
    const live = (input: number, seq: number, id?: string) => codexLiveMessagesFromEvent({ kind: "notification",
      method: id ? "item/completed" : "thread/tokenUsage/updated", turnId: "turn", seq,
      receivedAt: "2026-10-14T12:00:00Z", params: id ? { item: item(id, input) } : { tokenUsage: item("unused", input).tokenUsage },
    }, context);
    const initial = history("usage-1", 100);
    const current = [...initial, ...live(300, 1)];
    const refreshed = reconcileCodexAppHistoryMessages(history("usage-1", 200), current, initial, { preserveLiveProjection: true });
    const completed = live(350, 2, "usage-1");
    expect(completed[0]?.tokenUsage?.input).toBe(250);
    expect(mergeCodexAppHistoryMessages(refreshed, completed).reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(350);
    live(0, 3);
    live(100, 4, "after-reset");
    history("usage-1", 400);
    expect(live(150, 5)[0]?.tokenUsage?.input).toBe(50);
  });

  test("canonical usage owns overlapping standalone checkpoints and preserves uncovered live work", () => {
    const context = {};
    const usage = (input: number) => ({ inputTokens: input, cachedInputTokens: input / 2, outputTokens: input / 10 });
    const item = (input: number) => ({ id: "usage-1", type: "tokenUsage", tokenUsage: { last: usage(input), total: usage(input) } });
    const started = codexLiveMessagesFromEvent({ kind: "notification", method: "item/started", turnId: "turn",
      receivedAt: "2026-10-14T12:00:00Z", params: { item: item(100) },
    }, context);
    const extra = codexLiveMessagesFromEvent({ kind: "notification", method: "thread/tokenUsage/updated", turnId: "turn",
      receivedAt: "2026-10-14T12:00:01Z", params: { tokenUsage: { last: usage(150), total: usage(150) } },
    }, context);
    expect(codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-10-14T12:00:02Z", params: { item: item(150) },
    }, context)).toEqual([]);
    for (const canonicalInput of [130, 150]) {
      const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [item(canonicalInput)] }] });
      const current = [...started, ...extra];
      const merged = reconcileCodexAppHistoryMessages(history, current, current, { preserveLiveProjection: true });
      expect(merged.reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(150);
      expect(merged.reduce((sum, message) => sum + (message.tokenUsage?.cachedInput ?? 0), 0)).toBe(75);
      expect(merged.reduce((sum, message) => sum + (message.tokenUsage?.output ?? 0), 0)).toBe(15);
      expect(merged).toHaveLength(canonicalInput === 150 ? 1 : 2);
    }
  });

  test("usage ownership distinguishes reset epochs with overlapping cumulative ranges", () => {
    const context = {};
    const usage = (input: number) => ({ inputTokens: input, outputTokens: 0 });
    const current = [100, 0, 50].flatMap((input, seq) => codexLiveMessagesFromEvent({
      kind: "notification", method: seq === 0 ? "item/completed" : "thread/tokenUsage/updated", turnId: "turn", seq,
      receivedAt: "2026-10-14T12:00:00Z", params: seq === 0
        ? { item: { id: "before", type: "tokenUsage", tokenUsage: { last: usage(input), total: usage(input) } } }
        : { tokenUsage: { last: usage(input), total: usage(input) } },
    }, context));
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [
      { id: "before", type: "tokenUsage", tokenUsage: { last: usage(100), total: usage(100) } },
    ] }] });
    const merged = reconcileCodexAppHistoryMessages(history, current, current, { preserveLiveProjection: true });
    expect(merged.reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(150);
    expect(merged).toHaveLength(2);
  });

  test("an unanchored history epoch cannot suppress unrelated live usage", () => {
    const current = codexLiveMessagesFromEvent({ kind: "notification", method: "thread/tokenUsage/updated", turnId: "turn",
      receivedAt: "2026-10-14T12:00:00Z", params: { model: "older-model", tokenUsage: {
        last: { inputTokens: 100 }, total: { inputTokens: 100 },
      } },
    });
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [
      { id: "unknown-epoch", type: "tokenUsage", tokenUsage: { last: { inputTokens: 200 }, total: { inputTokens: 200 } } },
    ] }] });
    const merged = reconcileCodexAppHistoryMessages(history, current, current, { preserveLiveProjection: true });
    expect(merged).toContain(current[0]);
    expect(merged).toHaveLength(2);
  });

  test("a matched usage item aligns a truncated history page with the live reset epoch", () => {
    const context = {};
    const usage = (input: number) => ({ inputTokens: input, outputTokens: 0 });
    const beforeReset = [100, 0].flatMap((input, seq) => codexLiveMessagesFromEvent({
      kind: "notification", method: "thread/tokenUsage/updated", turnId: "turn", seq,
      receivedAt: "2026-10-14T12:00:00Z", params: { model: "model-before", tokenUsage: { last: usage(input), total: usage(input) } },
    }, context));
    const item = (input: number) => ({ id: "after-reset", type: "tokenUsage", tokenUsage: { last: usage(input), total: usage(input) } });
    const afterReset = codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", turnId: "turn",
      receivedAt: "2026-10-14T12:00:01Z", params: { model: "model-after", item: item(100) },
    }, context);
    for (const input of [100, 200]) {
      const history = codexAppHistoryMessagesFromThread({ model: "model-after", turns: [{ id: "turn", items: [item(input)] }] });
      const current = [...beforeReset, ...afterReset];
      const merged = reconcileCodexAppHistoryMessages(history, current, current, { preserveLiveProjection: true });
      expect(merged.filter(message => message.model === "model-before").reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(100);
      expect(merged.filter(message => message.model === "model-after").reduce((sum, message) => sum + (message.tokenUsage?.input ?? 0), 0)).toBe(input);
      expect(merged).toHaveLength(2);
    }
  });

  test("live zero cumulative checkpoints preserve a reset baseline", () => {
    const context = {};
    const ingest = (input: number) => codexLiveMessagesFromEvent({
      kind: "notification", method: "thread/tokenUsage/updated", receivedAt: "2026-10-14T12:00:00Z", turnId: "turn",
      params: { turnId: "turn", tokenUsage: {
        last: { inputTokens: 100, outputTokens: 10 }, total: { inputTokens: input, outputTokens: input / 10 },
      } },
    }, context);
    expect(ingest(100)[0]?.tokenUsage?.input).toBe(100);
    expect(ingest(0).filter(message => message.tokenUsage)).toEqual([]);
    expect(ingest(300)[0]?.tokenUsage).toMatchObject({ input: 300, output: 30 });
  });

  test("duplicate thread checkpoints do not fall through to legacy usage aliases", () => {
    const context = {};
    const event: CodexAppEvent = {
      kind: "notification", method: "thread/tokenUsage/updated", receivedAt: "2026-10-14T12:00:00Z", turnId: "turn",
      params: { turnId: "turn", tokenUsage: {
        last: { inputTokens: 100, outputTokens: 10 }, total: { inputTokens: 100, outputTokens: 10 },
      }, info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } } },
    };
    expect(codexLiveMessagesFromEvent(event, context)[0]?.tokenUsage?.input).toBe(100);
    expect(codexLiveMessagesFromEvent(event, context).filter(message => message.tokenUsage)).toEqual([]);
  });

  test("normalizes app-server token_count rows as assistant token usage", () => {
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "token_count",
      params: {
        type: "token_count",
        turnId: "turn-usage",
        info: {
          last_token_usage: {
            input_tokens: 1234,
            cached_input_tokens: 1000,
            output_tokens: 286,
            reasoning_output_tokens: 29,
            total_tokens: 1520,
          },
        },
      },
      turnId: "turn-usage",
      receivedAt: "2026-06-22T10:00:00.000Z",
    });

    expect(live).toEqual([
      {
        id: "codex-usage-turn-usage-2026-06-22T10:00:00.000Z",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-usage",
        tokensUsed: 286,
        tokenUsage: {
          input: 1234,
          cachedInput: 1000,
          cacheWriteInput: 0,
          output: 286,
          reasoningOutput: 29,
          total: 1520,
        },
        blocks: [],
      },
    ]);

    const history = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-usage",
          startedAt: 1782122400,
          items: [
            {
              id: "usage-item",
              type: "token_count",
              info: {
                last_token_usage: {
                  input_tokens: 1234,
                  cached_input_tokens: 1000,
                  output_tokens: 286,
                  reasoning_output_tokens: 29,
                  total_tokens: 1520,
                },
              },
            },
          ],
        },
      ],
    });

    expect(history).toEqual([
      {
        id: "codex-usage-usage-item",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-usage",
        tokensUsed: 286,
        tokenUsage: {
          input: 1234,
          cachedInput: 1000,
          cacheWriteInput: 0,
          output: 286,
          reasoningOutput: 29,
          total: 1520,
        },
        blocks: [],
      },
    ]);
  });

  test("uses the turn completion time for the final app-server history item", () => {
    const history = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-timed",
          startedAt: 1_789_724_814,
          completedAt: 1_789_725_502,
          items: [
            {
              id: "user-timed",
              type: "userMessage",
              content: [{ type: "text", text: "deploy it" }],
            },
            {
              id: "agent-timed",
              type: "agentMessage",
              text: "Deployment complete.",
            },
          ],
        },
      ],
    });

    expect(history.map((message) => message.timestamp)).toEqual([
      "2026-09-18T09:46:54.000Z",
      "2026-09-18T09:58:22.000Z",
      "2026-09-18T09:58:22.000Z",
    ]);
  });

  test("normalizes cumulative app-server token_count history as deltas", () => {
    const history = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-usage",
          startedAt: 1782122400,
          items: [
            {
              id: "usage-1",
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 100,
                  output_tokens: 20,
                  total_tokens: 120,
                },
              },
            },
            {
              id: "usage-2",
              type: "token_count",
              info: {
                total_token_usage: {
                  input_tokens: 145,
                  output_tokens: 35,
                  total_tokens: 180,
                },
              },
            },
          ],
        },
      ],
    });

    expect(history.map((message) => message.tokenUsage?.total)).toEqual([
      120, 60,
    ]);
    expect(history.map((message) => message.tokenUsage?.input)).toEqual([
      100, 45,
    ]);
    expect(history.map((message) => message.tokenUsage?.output)).toEqual([
      20, 15,
    ]);
  });

  test("normalizes live app-server token usage from turn updates", () => {
    const context = {};
    const first = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "turn/updated",
        params: {
          threadId: "thread-usage",
          turnId: "turn-usage",
          info: {
            total_token_usage: {
              input_tokens: 100,
              output_tokens: 20,
              total_tokens: 120,
            },
          },
        },
        threadId: "thread-usage",
        turnId: "turn-usage",
        receivedAt: "2026-06-22T10:00:00.000Z",
      },
      context,
    );
    const second = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "turn/updated",
        params: {
          threadId: "thread-usage",
          turnId: "turn-usage",
          info: {
            total_token_usage: {
              input_tokens: 145,
              output_tokens: 35,
              total_tokens: 180,
            },
          },
        },
        threadId: "thread-usage",
        turnId: "turn-usage",
        receivedAt: "2026-06-22T10:00:01.000Z",
      },
      context,
    );

    expect(first[0]?.tokenUsage).toMatchObject({
      input: 100,
      output: 20,
      total: 120,
    });
    expect(second[0]?.tokenUsage).toMatchObject({
      input: 45,
      output: 15,
      total: 60,
    });
  });

  test("normalizes live app-server thread token usage notifications", () => {
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-usage",
        turnId: "turn-usage",
        tokenUsage: {
          last: {
            inputTokens: 2345,
            cachedInputTokens: 2000,
            cacheWriteInputTokens: 12,
            outputTokens: 91,
            reasoningOutputTokens: 17,
            totalTokens: 2453,
          },
          total: {
            inputTokens: 3000,
            cachedInputTokens: 2500,
            cacheWriteInputTokens: 12,
            outputTokens: 121,
            reasoningOutputTokens: 22,
            totalTokens: 3143,
          },
        },
      },
      threadId: "thread-usage",
      turnId: "turn-usage",
      receivedAt: "2026-06-22T10:00:02.000Z",
    });

    expect(live).toEqual([
      {
        id: "codex-usage-turn-usage-2026-06-22T10:00:02.000Z",
        role: "assistant",
        timestamp: "2026-06-22T10:00:02.000Z",
        turnId: "turn-usage",
        tokensUsed: 91,
        tokenUsageRanges: [{
          epoch: 0,
          start: { input: 655, cachedInput: 500, cacheWriteInput: 0, output: 30, reasoningOutput: 5, total: 690 },
          end: { input: 3000, cachedInput: 2500, cacheWriteInput: 12, output: 121, reasoningOutput: 22, total: 3143 },
        }],
        tokenUsage: {
          input: 2345,
          cachedInput: 2000,
          cacheWriteInput: 12,
          output: 91,
          reasoningOutput: 17,
          total: 2453,
        },
        blocks: [],
      },
    ]);
  });

  test("normalizes root app-server usage fields in live events", () => {
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "turn/completed",
      params: {
        threadId: "thread-usage",
        turnId: "turn-usage",
        last_token_usage: {
          input_tokens: 70,
          cached_input_tokens: 64,
          output_tokens: 12,
          reasoning_output_tokens: 3,
          total_tokens: 82,
        },
      },
      threadId: "thread-usage",
      turnId: "turn-usage",
      receivedAt: "2026-06-22T10:00:02.000Z",
    });

    expect(live).toEqual([
      {
        id: "codex-usage-turn-usage-2026-06-22T10:00:02.000Z",
        role: "assistant",
        timestamp: "2026-06-22T10:00:02.000Z",
        turnId: "turn-usage",
        tokensUsed: 12,
        tokenUsage: {
          input: 70,
          cachedInput: 64,
          cacheWriteInput: 0,
          output: 12,
          reasoningOutput: 3,
          total: 82,
        },
        blocks: [],
      },
      {
        id: "codex-turn-complete-turn-usage",
        role: "system",
        timestamp: "2026-06-22T10:00:02.000Z",
        turnId: "turn-usage",
        blocks: [{ type: "marker", text: "[Task complete]" }],
      },
    ]);
  });

  test("prefers app-server last_token_usage over cumulative totals", () => {
    const context = {};
    const first = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "token_count",
        params: {
          type: "token_count",
          turnId: "turn-usage",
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
        turnId: "turn-usage",
        receivedAt: "2026-06-22T10:00:00.000Z",
      },
      context,
    );
    const second = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "token_count",
        params: {
          type: "token_count",
          turnId: "turn-usage",
          info: {
            total_token_usage: {
              input_tokens: 1300,
              output_tokens: 250,
              total_tokens: 1550,
            },
          },
        },
        turnId: "turn-usage",
        receivedAt: "2026-06-22T10:00:01.000Z",
      },
      context,
    );

    expect([first[0]?.tokenUsage?.total, second[0]?.tokenUsage?.total]).toEqual(
      [150, 350],
    );
    expect([first[0]?.tokenUsage?.input, second[0]?.tokenUsage?.input]).toEqual(
      [120, 300],
    );
  });

  test("normalizes app-server history and live view_image snapshots to the same visual contract", () => {
    const viewImageItem = {
      id: "view-1",
      type: "dynamicToolCall",
      tool: "view_image",
      arguments: JSON.stringify({
        path: "/tmp/asset-preview.png",
        detail: "high",
      }),
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [viewImageItem] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        item: viewImageItem,
        threadId: "thread-1",
        turnId: "turn-1",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    });

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    const user = {
      role: "user" as const,
      blocks: [{ type: "text" as const, text: "show it" }],
    };
    expect(visualContract(buildVisualTranscriptItems([user, ...live]))).toEqual(
      visualContract(buildVisualTranscriptItems([user, ...history])),
    );
  });

  test("preserves collaboration prompts and per-child results in app-server history and live events", () => {
    const item = {
      type: "collabAgentToolCall", id: "spawn-call", tool: "spawnAgent",
      status: "completed", senderThreadId: "parent", receiverThreadIds: ["child"],
      prompt: "Review rendering.\nKeep this complete task visible.",
      model: "gpt-6-astra", reasoningEffort: "high",
      agentsStates: { child: { status: "running", message: null } },
    };
    const history = codexAppHistoryMessagesFromThread({
      id: "parent", turns: [{ id: "turn", items: [item] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification", method: "item/completed", threadId: "parent", turnId: "turn",
      receivedAt: "2026-10-11T12:00:00.000Z", params: { item },
    });
    expect(history.flatMap(message => message.blocks)).toEqual(live.flatMap(message => message.blocks));
    expect(history.flatMap(message => message.blocks)).toEqual([
      expect.objectContaining({ type: "subagent", subagentId: "child", subagentAction: "spawn",
        subagentStatus: "running", subagentMessage: item.prompt, subagentModel: item.model,
        subagentEffort: "high" }),
    ]);
    const wait = { ...item, id: "wait-call", tool: "wait", prompt: null,
      receiverThreadIds: ["child", "other"],
      agentsStates: { child: { status: "completed", message: "Review complete." },
        other: { status: "errored", message: "Failed to initialize." } } };
    expect(codexAppHistoryMessagesFromThread({ turns: [{ id: "turn", items: [wait] }] })
      .flatMap(message => message.blocks)).toEqual([
        expect.objectContaining({ subagentId: "child", subagentStatus: "completed", subagentResult: "Review complete." }),
        expect.objectContaining({ subagentId: "other", subagentStatus: "failed", subagentResult: "Failed to initialize." }),
      ]);
  });

  test("retains resolved subagent model and distinguishes child-to-parent activity", () => {
    const messages = codexAppHistoryMessagesFromThread({
      id: "child", parentThreadId: "parent", turns: [{ id: "turn", items: [{
        type: "subAgentActivity", id: "send-parent", kind: "interacted",
        agentThreadId: "parent", agentPath: "/root", model: "gpt-6-astra", reasoningEffort: "high",
      }] }],
    });
    expect(messages[0]?.blocks[0]).toMatchObject({
      subagentId: "parent", subagentIsParent: true,
      subagentModel: "gpt-6-astra", subagentEffort: "high",
    });
  });

  test("replaces native subagent snapshots immutably so the roster observes same-ID completion", () => {
    const track = createVisualSubagentTracker();
    const event = { kind: "notification" as const, method: "item/started", threadId: "parent", turnId: "turn", receivedAt: "2026-10-11T12:00:00.000Z", params: { item: { type: "collabAgentToolCall", id: "wait", tool: "wait", receiverThreadIds: ["child"], agentsStates: { child: { status: "running", message: null as string | null } } } } };
    const running = codexLiveMessagesFromEvent(event);
    expect(track(running)).toMatchObject([{ id: "child", status: "running" }]);
    const completed = codexLiveMessagesFromEvent({ ...event, method: "item/completed", params: { item: { ...event.params.item, agentsStates: { child: { status: "completed", message: "Reviewed" } } } } });
    expect(completed[0]?.id).toBe(running[0]?.id);
    expect(completed[0]).not.toBe(running[0]);
    expect(running[0]?.blocks[0]?.subagentStatus).toBe("running");
    expect(track(completed)).toMatchObject([{ id: "child", status: "completed", result: "Reviewed" }]);
  });

  test("normalizes app-server subagent history and live snapshots to the same visual contract", () => {
    const subagentId = "019f27fe-0f3d-7a50-8371-3344fbaee5d0";
    const spawnItem = {
      id: "call-spawn",
      type: "dynamicToolCall",
      tool: "spawn_agent",
      arguments: {
        agent_type: "explorer",
        model: "gpt-5.5",
        reasoning_effort: "xhigh",
        message: "Inspect OpenUSD material imports.",
      },
      result: {
        agent_id: subagentId,
        nickname: "Leibniz",
      },
    };
    const waitItem = {
      id: "call-wait",
      type: "dynamicToolCall",
      tool: "wait_agent",
      arguments: {
        targets: [subagentId],
        timeout_ms: 3600000,
      },
      result: {
        status: {
          [subagentId]: {
            completed: "**Findings**\n\n- First finding.",
          },
        },
      },
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [spawnItem, waitItem] }],
    });
    const spawnStartedItem = { ...spawnItem };
    delete (spawnStartedItem as Partial<typeof spawnItem>).result;
    const liveStart = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        item: spawnStartedItem,
        threadId: "thread-1",
        turnId: "turn-1",
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T09:59:59.000Z",
    });
    expect(liveStart).toEqual([
      {
        id: "codex-tool-call-spawn",
        role: "assistant",
        timestamp: "2026-06-22T09:59:59.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_use",
            toolName: "spawn_agent",
            toolInput: spawnItem.arguments,
            toolUseId: "call-spawn",
            subagentAction: "spawn",
            subagentStatus: "running",
            subagentType: "explorer",
            subagentModel: "gpt-5.5",
            subagentEffort: "xhigh",
            subagentMessage: "Inspect OpenUSD material imports.",
          },
        ],
      },
    ]);
    const live = [
      ...codexLiveMessagesFromEvent({
        kind: "notification",
        method: "item/completed",
        params: {
          item: spawnItem,
          threadId: "thread-1",
          turnId: "turn-1",
        },
        threadId: "thread-1",
        turnId: "turn-1",
        receivedAt: "2026-06-22T10:00:00.000Z",
      }),
      ...codexLiveMessagesFromEvent({
        kind: "notification",
        method: "item/completed",
        params: {
          item: waitItem,
          threadId: "thread-1",
          turnId: "turn-1",
        },
        threadId: "thread-1",
        turnId: "turn-1",
        receivedAt: "2026-06-22T10:00:01.000Z",
      }),
    ];

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));

    const historyEntries = buildVisualWorkDisplayEntries(
      buildVisualTranscriptItems([
        { role: "user", blocks: [{ type: "text", text: "start" }] },
        ...history,
      ]).find((item) => item.kind === "work")?.entries ?? [],
    );
    const spawn = historyEntries.find(
      (entry) => entry.entry.blocks[0]?.toolName === "spawn_agent",
    );
    const wait = historyEntries.find(
      (entry) => entry.entry.blocks[0]?.toolName === "wait_agent",
    );
    expect(
      visualSubagentMetaFromBlocks(
        spawn?.entry.blocks[0],
        spawn?.pairedResult?.blocks[0],
      ),
    ).toMatchObject({
      action: "spawn",
      id: subagentId,
      nickname: "Leibniz",
      type: "explorer",
    });
    expect(
      visualSubagentMetaFromBlocks(
        wait?.entry.blocks[0],
        wait?.pairedResult?.blocks[0],
      ),
    ).toMatchObject({
      action: "wait",
      status: "completed",
      id: subagentId,
      result: "**Findings**\n\n- First finding.",
    });
  });

  test("normalizes dedicated app-server subagent activity in history and live mode", () => {
    const activity = {
      type: "subAgentActivity",
      id: "call-spawn-audio",
      kind: "started",
      agentThreadId: "01a0874c-317f-7b63-ad0d-3b22af3faa93",
      agentPath: "/root/audio_types",
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [activity] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: { item: activity, threadId: "thread-1", turnId: "turn-1" },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-09-09T17:51:52.750Z",
    });

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    expect(history).toEqual([
      {
        id: "codex-subagent-call-spawn-audio",
        role: "assistant",
        timestamp: undefined,
        turnId: "turn-1",
        blocks: [
          {
            type: "subagent",
            toolUseId: "call-spawn-audio",
            subagentId: "01a0874c-317f-7b63-ad0d-3b22af3faa93",
            subagentNickname: "audio_types",
            subagentAction: "spawn",
            subagentStatus: "running",
          },
        ],
      },
    ]);
  });

  test("normalizes response-style app-server subagent calls into visible work entries", () => {
    const subagentId = "019f2814-918b-7ba2-bc07-ed683bb1a769";
    const spawnCall = {
      id: "call-spawn",
      call_id: "call-spawn",
      type: "function_call",
      name: "spawn_agent",
      arguments: JSON.stringify({
        agent_type: "explorer",
        model: "gpt-5.5",
        reasoning_effort: "xhigh",
        message: "Compare hdEmscripten against hdStorm.",
      }),
    };
    const spawnOutput = {
      call_id: "call-spawn",
      type: "function_call_output",
      output: JSON.stringify({
        agent_id: subagentId,
        nickname: "Aristotle",
      }),
    };
    const waitCall = {
      id: "call-wait",
      call_id: "call-wait",
      type: "function_call",
      name: "wait_agent",
      arguments: JSON.stringify({
        targets: [subagentId],
        timeout_ms: 3600000,
      }),
    };
    const waitOutput = {
      call_id: "call-wait",
      type: "function_call_output",
      output: JSON.stringify({
        status: {
          [subagentId]: {
            completed: "Fresh subagent found five remaining differences.",
          },
        },
      }),
    };
    const notificationText =
      "<subagent_notification>\n" +
      JSON.stringify({
        agent_path: subagentId,
        status: {
          completed: "Fresh subagent found five remaining differences.",
        },
      }) +
      "\n</subagent_notification>";
    const history = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          items: [
            {
              id: "user-1",
              type: "userMessage",
              content: [
                {
                  type: "text",
                  text: "Let a strong subagent compare the implementations.",
                },
              ],
            },
            {
              id: "assistant-1",
              type: "agentMessage",
              text: "I’ll do another clean-room pass with a fresh strong explorer.",
            },
            spawnCall,
            spawnOutput,
            {
              id: "assistant-2",
              type: "agentMessage",
              text: "Aristotle is running independently now.",
            },
            waitCall,
            waitOutput,
            {
              id: "subagent-notification",
              type: "userMessage",
              content: [{ type: "text", text: notificationText }],
            },
            {
              id: "assistant-3",
              type: "agentMessage",
              text: "Fresh subagent found five remaining differences.",
            },
          ],
        },
      ],
    });

    const items = buildVisualTranscriptItems(history);
    const work = items.find((item) => item.kind === "work");
    expect(work?.kind).toBe("work");
    if (!work || work.kind !== "work") return;
    expect(visualWorkSummary(work.entries)).toMatchObject({
      subagents: 1,
    });
    const displayEntries = buildVisualWorkDisplayEntries(work.entries);
    const spawn = displayEntries.find(
      (entry) => entry.entry.blocks[0]?.toolName === "spawn_agent",
    );
    const wait = displayEntries.find(
      (entry) => entry.entry.blocks[0]?.toolName === "wait_agent",
    );
    expect(
      visualSubagentMetaFromBlocks(
        spawn?.entry.blocks[0],
        spawn?.pairedResult?.blocks[0],
      ),
    ).toMatchObject({
      action: "spawn",
      id: subagentId,
      nickname: "Aristotle",
      type: "explorer",
    });
    expect(
      visualSubagentMetaFromBlocks(
        wait?.entry.blocks[0],
        wait?.pairedResult?.blocks[0],
      ),
    ).toMatchObject({
      action: "wait",
      id: subagentId,
      status: "completed",
      result: "Fresh subagent found five remaining differences.",
    });
    expect(
      displayEntries.some(
        (entry) => entry.entry.blocks[0]?.type === "subagent",
      ),
    ).toBe(false);

    const liveToolNames = new Map<string, string>();
    const live = [
      ...codexLiveMessagesFromEvent(
        {
          kind: "notification",
          method: "item/started",
          params: { item: spawnCall, threadId: "thread-1", turnId: "turn-1" },
          threadId: "thread-1",
          turnId: "turn-1",
          receivedAt: "2026-06-22T10:00:00.000Z",
        },
        { toolNames: liveToolNames },
      ),
      ...codexLiveMessagesFromEvent(
        {
          kind: "notification",
          method: "item/completed",
          params: { item: spawnOutput, threadId: "thread-1", turnId: "turn-1" },
          threadId: "thread-1",
          turnId: "turn-1",
          receivedAt: "2026-06-22T10:00:01.000Z",
        },
        { toolNames: liveToolNames },
      ),
    ];
    expect(live.map((message) => message.blocks[0]?.type)).toEqual([
      "tool_use",
      "tool_result",
    ]);
    expect(live[1]?.blocks[0]).toMatchObject({
      type: "tool_result",
      toolName: "spawn_agent",
      subagentAction: "spawn",
      subagentId,
      subagentNickname: "Aristotle",
    });

    const attachContext = {};
    const attachedHistory = codexAppHistoryMessagesFromThread(
      {
        turns: [{ id: "turn-1", items: [spawnCall] }],
      },
      attachContext,
    );
    const attachedLiveOutput = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "item/completed",
        params: { item: spawnOutput, threadId: "thread-1", turnId: "turn-1" },
        threadId: "thread-1",
        turnId: "turn-1",
        receivedAt: "2026-06-22T10:00:01.000Z",
      },
      attachContext,
    );
    expect(attachedHistory[0]?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolName: "spawn_agent",
    });
    expect(attachedLiveOutput[0]?.blocks[0]).toMatchObject({
      type: "tool_result",
      toolName: "spawn_agent",
      subagentAction: "spawn",
      subagentId,
      subagentNickname: "Aristotle",
    });
  });

  test("normalizes app-server view_image calls into visible media", () => {
    const messages = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          items: [
            {
              id: "view-1",
              type: "dynamicToolCall",
              tool: "view_image",
              arguments: {
                path: "/tmp/asset-preview.png",
                detail: "high",
              },
            },
          ],
        },
      ],
    });

    expect(messages).toEqual([
      {
        id: "codex-tool-view-1",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_use",
            toolName: "view_image",
            toolInput: {
              path: "/tmp/asset-preview.png",
              detail: "high",
            },
            toolUseId: "view-1",
          },
          {
            type: "media",
            mediaKind: "image",
            path: "/tmp/asset-preview.png",
            title: "asset-preview.png",
            alt: "asset-preview.png",
          },
        ],
      },
    ]);
  });

  test.each(["item/started", "item/completed"])("normalizes standalone %s image views to the history media contract", (method) => {
    const item = { id: "image-view-1", type: "imageView", path: "file:///tmp/viewed%20image%20%231.png" };
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn-1", items: [item] }] });
    const live = codexLiveMessagesFromEvent({ kind: "notification", method,
      threadId: "thread-1", turnId: "turn-1", receivedAt: "2026-11-13T16:20:23.000Z",
      params: { threadId: "thread-1", turnId: "turn-1", item } });
    expect(live).toHaveLength(1);
    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    expect(live[0]!.blocks[0]).toMatchObject({ type: "media", mediaKind: "image", path: item.path });
  });

  test("keeps app-server imageView items in their timeline work entries", () => {
    const messages = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-1",
          startedAt: 1782122400,
          items: [
            {
              id: "user-1",
              type: "userMessage",
              content: [{ type: "text", text: "compare both renders" }],
            },
            {
              id: "image-baseline",
              type: "imageView",
              path: "/tmp/baseline.png",
            },
            {
              id: "image-candidate",
              type: "imageView",
              path: "/tmp/candidate.png",
            },
            {
              id: "answer-1",
              type: "agentMessage",
              text: "The candidate is cleaner.",
            },
          ],
        },
      ],
    });
    const work = buildVisualTranscriptItems(messages).find(
      (item) => item.kind === "work",
    );
    if (!work || work.kind !== "work") throw new Error("expected work item");

    expect(
      work.entries.flatMap((entry) =>
        entry.blocks.flatMap((block) =>
          block.type === "media" && block.mediaKind === "image"
            ? [block.path]
            : [],
        ),
      ),
    ).toEqual(["/tmp/baseline.png", "/tmp/candidate.png"]);
  });

  test("normalizes app-server write_stdin history and live results as read logs", () => {
    const writeStdinItem = {
      id: "call-logs",
      type: "dynamicToolCall",
      tool: "write_stdin",
      arguments: {
        session_id: 55249,
        chars: "",
        yield_time_ms: 5000,
        max_output_tokens: 8000,
      },
      result:
        "Chunk ID: 07acea\nWall time: 5.0019 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n500/700\n",
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [writeStdinItem] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: writeStdinItem,
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    });

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));

    const work = buildVisualTranscriptItems([
      {
        role: "user" as const,
        blocks: [{ type: "text" as const, text: "keep watching the logs" }],
      },
      ...live,
    ]).find((item) => item.kind === "work");
    if (!work || work.kind !== "work") {
      throw new Error("expected work item");
    }
    const entries = buildVisualWorkDisplayEntries(work.entries);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.pairedToolUse?.blocks[0]?.toolName).toBe("write_stdin");
    expect(entries[0]?.entry.blocks[0]).toMatchObject({
      type: "tool_result",
      toolName: "write_stdin",
      text: expect.stringContaining("500/700"),
    });
  });

  test("normalizes app-server write_stdin content items in live and history", () => {
    const writeStdinItem = {
      id: "call-logs",
      type: "dynamicToolCall",
      tool: "write_stdin",
      arguments: {
        session_id: 55249,
        chars: "",
        yield_time_ms: 5000,
        max_output_tokens: 8000,
      },
      status: "completed",
      contentItems: [
        {
          type: "inputText",
          text: "Chunk ID: 07acea\nWall time: 5.0019 seconds\nProcess running with session ID 55249\nOriginal token count: 2\nOutput:\n500/700\n",
        },
      ],
      success: true,
      durationMs: 5002,
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [writeStdinItem] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: writeStdinItem,
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    });

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    expect(live).toContainEqual(
      expect.objectContaining({
        id: "codex-output-call-logs",
        role: "tool",
        blocks: [
          expect.objectContaining({
            type: "tool_result",
            toolName: "write_stdin",
            text: expect.stringContaining("500/700"),
          }),
        ],
      }),
    );
  });

  test.each(["array", "mcp-envelope"])("preserves base64 tool images in %s live and history output without dumping image bytes into text", (shape) => {
    const data = Buffer.from("image bytes").toString("base64");
    const image = shape === "array"
      ? { type: "image", source: { type: "base64", media_type: "image/png", data } }
      : { type: "image", mimeType: "image/png", data };
    const content = [{ type: "text", text: "Screenshot captured." }, image];
    const item = { id: "mcp-image", type: "mcpToolCall", tool: "capture_screenshot", arguments: {},
      result: shape === "array" ? content : { content, structuredContent: { width: 320, height: 180 } } };
    const history = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn-1", items: [item] }] });
    const live = codexLiveMessagesFromEvent({ kind: "notification", method: "item/completed", threadId: "thread-1", turnId: "turn-1",
      receivedAt: "2026-11-13T16:20:23.000Z", params: { threadId: "thread-1", turnId: "turn-1", item } });
    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    const blocks = live.flatMap(message => message.blocks);
    expect(blocks.find(block => block.type === "media")).toMatchObject({ mediaKind: "image", mimeType: "image/png", url: `data:image/png;base64,${data}` });
    const text = blocks.filter(block => block.type === "tool_result").map(block => block.text).join("\n");
    expect(text).toContain("Screenshot captured.");
    expect(text).not.toContain(data);
    if (shape === "mcp-envelope") expect(text).toContain('"width": 320');
  });

  test("retains MCP error metadata and unfamiliar structured tool output", () => {
    for (const result of [
      { content: [{ type: "text", text: "Capture failed" }], isError: true, structuredContent: { reason: "unavailable" } },
      { content: [{ custom: "domain data" }], label: "structured result" },
    ]) {
      const messages = codexAppHistoryMessagesFromThread({ turns: [{ id: "turn-1", items: [{ id: "result-metadata", type: "mcpToolCall", tool: "capture_screenshot", result }] }] });
      const text = messages.flatMap(message => message.blocks).find(block => block.type === "tool_result")?.text;
      if ("isError" in result) {
        expect(text).toContain("Capture failed");
        expect(text).toContain('"isError": true');
        expect(text).toContain('"reason": "unavailable"');
      } else expect(text).toBe(JSON.stringify(result, null, 2));
    }
  });

  test("normalizes app-server tool output image content in live and history", () => {
    const dataUrl = `data:image/png;base64,${Buffer.from("image bytes").toString("base64")}`;
    const toolUse = {
      id: "call-preview",
      call_id: "call-preview",
      type: "function_call",
      name: "exec_command",
      arguments: JSON.stringify({ cmd: "node render-preview.mjs" }),
    };
    const toolResult = {
      id: "call-preview",
      call_id: "call-preview",
      type: "function_call_output",
      output: [
        { type: "input_text", text: "Preview generated." },
        {
          type: "input_image",
          image_url: {
            url: dataUrl,
          },
        },
      ],
    };
    const historyContext = {};
    const history = codexAppHistoryMessagesFromThread(
      { turns: [{ id: "turn-1", items: [toolUse, toolResult] }] },
      historyContext,
    );
    const liveContext = {};
    const live = [
      ...codexLiveMessagesFromEvent(
        {
          kind: "notification",
          method: "item/started",
          params: { item: toolUse, threadId: "thread-1", turnId: "turn-1" },
          threadId: "thread-1",
          turnId: "turn-1",
          receivedAt: "2026-06-22T10:00:00.000Z",
        },
        liveContext,
      ),
      ...codexLiveMessagesFromEvent(
        {
          kind: "notification",
          method: "item/completed",
          params: { item: toolResult, threadId: "thread-1", turnId: "turn-1" },
          threadId: "thread-1",
          turnId: "turn-1",
          receivedAt: "2026-06-22T10:00:01.000Z",
        },
        liveContext,
      ),
    ];

    expect(stripTimestamps(live)).toEqual(stripTimestamps(history));
    expect(live[1]?.blocks).toEqual([
      {
        type: "tool_result",
        toolName: "exec_command",
        toolUseId: "call-preview",
        text: "Preview generated.",
      },
      {
        type: "media",
        mediaKind: "image",
        mimeType: "image/png",
        url: dataUrl,
        title: "Image",
        alt: "Image",
      },
    ]);
  });

  test("normalizes app-server write_stdin starts before results arrive", () => {
    const messages = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "call-logs",
          type: "dynamicToolCall",
          tool: "write_stdin",
          arguments: {
            session_id: 55249,
            chars: "",
            yield_time_ms: 5000,
            max_output_tokens: 8000,
          },
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    });

    expect(messages).toEqual([
      {
        id: "codex-tool-call-logs",
        role: "assistant",
        timestamp: "2026-06-22T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_use",
            toolName: "write_stdin",
            toolInput: {
              session_id: 55249,
              chars: "",
              yield_time_ms: 5000,
              max_output_tokens: 8000,
            },
            toolUseId: "call-logs",
          },
        ],
      },
    ]);
  });

  test("uses app-server item lifecycle timestamps for live item messages", () => {
    const started = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        startedAtMs: Date.parse("2026-06-22T10:00:03.000Z"),
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "call-logs",
          type: "dynamicToolCall",
          tool: "write_stdin",
          arguments: { session_id: 55249, chars: "" },
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:00.000Z",
    });
    const completed = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        completedAtMs: Date.parse("2026-06-22T10:00:04.000Z"),
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "call-logs",
          type: "dynamicToolCall",
          tool: "write_stdin",
          arguments: { session_id: 55249, chars: "" },
          result: "done",
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-06-22T10:00:01.000Z",
    });

    expect(started[0]?.timestamp).toBe("2026-06-22T10:00:03.000Z");
    expect(completed[0]?.timestamp).toBe("2026-06-22T10:00:04.000Z");
  });

  test("normalizes app-server image generation starts as visible tool calls", () => {
    const messages = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "image-1",
          type: "imageGeneration",
          prompt: "duberman",
          status: "generating",
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-07-02T15:41:04.000Z",
    });

    expect(messages).toEqual([
      {
        id: "codex-tool-image-1",
        role: "assistant",
        timestamp: "2026-07-02T15:41:04.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "tool_use",
            toolName: "image_generation_call",
            toolInput: { prompt: "duberman", status: "generating" },
            toolUseId: "image-1",
          },
        ],
      },
    ]);
  });

  test("keeps prompt-bearing image generation input when live completion updates are sparse", () => {
    const context = {};
    const start = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "image-1",
            type: "imageGeneration",
            prompt: "a heroic Duberman sticker",
            status: "generating",
          },
        },
        threadId: "thread-1",
        turnId: "turn-1",
        receivedAt: "2026-07-02T15:41:04.000Z",
      },
      context,
    );
    const completed = codexLiveMessagesFromEvent(
      {
        kind: "notification",
        method: "item/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "image-1",
            type: "imageGeneration",
            status: "completed",
            savedPath: "/tmp/duberman.png",
          },
        },
        threadId: "thread-1",
        turnId: "turn-1",
        receivedAt: "2026-07-02T15:42:10.000Z",
      },
      context,
    );

    expect(start[0]?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolInput: {
        prompt: "a heroic Duberman sticker",
        status: "generating",
      },
    });
    expect(completed[0]?.blocks[0]).toMatchObject({
      type: "tool_use",
      toolName: "image_generation_call",
      toolInput: {
        prompt: "a heroic Duberman sticker",
        status: "generating",
      },
    });
    expect(completed[1]?.blocks[0]).toMatchObject({
      type: "tool_result",
      text: "Generated image",
      toolName: "image_generation_call",
    });
    expect(completed[2]?.blocks[0]).toMatchObject({
      type: "media",
      path: "/tmp/duberman.png",
      toolName: "image_generation_call",
    });
  });

  test("normalizes app-server image generation history and live snapshots to the same visual contract", () => {
    const userItem = {
      id: "user-1",
      type: "userMessage",
      content: [{ type: "text", text: "make a duberman" }],
    };
    const imageItem = {
      id: "image-1",
      type: "imageGeneration",
      prompt: "duberman",
      status: "completed",
      savedPath: "/tmp/duberman.png",
    };
    const finalItem = {
      id: "answer-1",
      type: "agentMessage",
      text: "Generated your Duberman image.",
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [userItem, imageItem, finalItem] }],
    });
    const live = [
      {
        id: "codex-user-user-1",
        role: "user" as const,
        blocks: [{ type: "text" as const, text: "make a duberman" }],
      },
      ...codexLiveMessagesFromEvent({
        kind: "notification",
        method: "item/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: imageItem,
        },
        threadId: "thread-1",
        turnId: "turn-1",
        receivedAt: "2026-07-02T15:42:10.000Z",
      }),
      {
        id: "codex-agent-answer-1",
        role: "assistant" as const,
        timestamp: "2026-07-02T15:42:11.000Z",
        blocks: [{ type: "text" as const, text: finalItem.text }],
      },
    ];

    expect(visualContract(buildVisualTranscriptItems(live))).toEqual(
      visualContract(buildVisualTranscriptItems(history)),
    );
    const items = buildVisualTranscriptItems(history);
    const response = items.findLast((item) => item.kind === "message");
    if (!response || response.kind !== "message") {
      throw new Error("expected final message");
    }
    expect(response.blocks.map((block) => block.type)).toEqual([
      "media",
      "text",
    ]);
    const work = items.find((item) => item.kind === "work");
    if (!work || work.kind !== "work") throw new Error("expected work item");
    const displayEntries = buildVisualWorkDisplayEntries(work.entries);
    expect(displayEntries).toHaveLength(1);
    expect(displayEntries[0]?.pairedMedia).toEqual([
      expect.objectContaining({
        type: "media",
        mediaKind: "image",
        path: "/tmp/duberman.png",
      }),
    ]);
  });

  test("preserves secret input semantics in question blocks", () => {
    const messages = codexLiveMessagesFromEvent({
      kind: "request",
      id: 9,
      method: "item/tool/requestUserInput",
      threadId: "thread-1",
      receivedAt: "2026-11-20T00:00:00Z",
      params: {
        questions: [{ id: "token", question: "Which token?", isSecret: true }],
      },
    });
    expect(messages[0]?.blocks[0]?.questionSecret).toBe(true);
  });

  test("normalizes async app-server questions identically in history and live events", () => {
    const question = {
      id: "call-question",
      type: "agentMessage",
      delivery: "async",
      text: "Should exports include OTIO?\n\n1. Rendered media only\n2. Include OTIO",
      questions: [{
        title: "Should exports include OTIO?",
        options: ["Rendered media only", "Include OTIO"],
      }],
    };
    const history = codexAppHistoryMessagesFromThread({
      turns: [{ id: "turn-1", items: [question] }],
    });
    const live = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: { item: question, completedAtMs: 1_757_696_640_000 },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-09-12T17:04:01.000Z",
    });

    expect(history).toEqual([{
      id: "codex-agent-call-question",
      role: "assistant",
      timestamp: undefined,
      turnId: "turn-1",
      blocks: [{
        type: "question",
        text: "Should exports include OTIO?",
        questionId: "call-question:0",
        questionOptions: [
          { label: "Rendered media only" },
          { label: "Include OTIO" },
        ],
      }],
    }]);
    expect(live).toEqual([{
      ...history[0],
      timestamp: "2025-09-12T17:04:00.000Z",
    }]);

    const context = {};
    const liveCall = codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        item: {
          type: "function_call",
          name: "request_user_input_async",
          call_id: "call-question",
          arguments: JSON.stringify({ questions: question.questions }),
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-09-12T17:04:01.000Z",
    }, context);
    expect(liveCall[0]?.blocks).toEqual(history[0]?.blocks);
    expect(codexLiveMessagesFromEvent({
      kind: "notification",
      method: "item/completed",
      params: {
        item: {
          type: "function_call_output",
          call_id: "call-question",
          output: JSON.stringify({ accepted: true }),
        },
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-09-12T17:04:02.000Z",
    }, context)).toEqual([]);
  });

  test("projects pending app-server input requests into the transcript flow", () => {
    const messages = codexLiveMessagesFromEvent({
      kind: "request",
      id: 42,
      method: "item/tool/requestUserInput",
      params: {
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which scope should this use?",
            options: [
              { label: "Current file", description: "Only this file" },
              { label: "Project", description: "The whole project" },
            ],
          },
        ],
      },
      threadId: "thread-1",
      turnId: "turn-1",
      receivedAt: "2026-09-29T10:00:00.000Z",
    });

    expect(messages).toEqual([
      {
        id: "codex-question-request-42",
        role: "assistant",
        timestamp: "2026-09-29T10:00:00.000Z",
        turnId: "turn-1",
        blocks: [
          {
            type: "question",
            text: "Which scope should this use?",
            questionId: "42:scope",
            questionOptions: [
              { label: "Current file", description: "Only this file" },
              { label: "Project", description: "The whole project" },
            ],
          },
        ],
      },
    ]);
  });

  test("keeps an async question attached to the selected answer", () => {
    expect(codexAsyncQuestionAnswerText(
      "Should exports include OTIO?",
      "Rendered media only",
    )).toBe("Regarding “Should exports include OTIO?”: Rendered media only");
  });

  test("merges app-server history before live events without duplicating item ids", () => {
    const history = codexAppHistoryMessagesFromThread({
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [
            {
              id: "agent-1",
              type: "agentMessage",
              text: "partial",
            },
          ],
        },
      ],
    });
    const live = [
      {
        id: "codex-agent-agent-1",
        role: "assistant" as const,
        blocks: [{ type: "text" as const, text: "partial plus live tail" }],
      },
      {
        id: "codex-agent-agent-2",
        role: "assistant" as const,
        blocks: [{ type: "text" as const, text: "new live message" }],
      },
    ];

    expect(mergeCodexAppHistoryMessages(history, live)).toEqual([
      live[0],
      live[1],
      history.at(-1),
    ]);
  });

  test("reconciles a refreshed latest page without retaining stale messages inside it", () => {
    const older = {
      id: "older",
      role: "user" as const,
      timestamp: "2026-09-10T09:00:00.000Z",
      blocks: [{ type: "text", text: "older" }],
    };
    const partial = {
      id: "overlap",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:00:00.000Z",
      blocks: [{ type: "text", text: "partial" }],
    };
    const stale = {
      id: "stale",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:01:00.000Z",
      blocks: [{ type: "text", text: "no longer in the thread" }],
    };
    const authoritative = {
      ...partial,
      blocks: [{ type: "text", text: "complete authoritative reply" }],
    };
    const latest = {
      id: "latest",
      role: "user" as const,
      timestamp: "2026-09-10T10:02:00.000Z",
      blocks: [{ type: "text", text: "latest" }],
    };
    const arrivedDuringRead = {
      id: "live-tail",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:02:00.000Z",
      blocks: [{ type: "text", text: "still live" }],
    };

    expect(
      reconcileCodexAppHistoryMessages(
        [authoritative, latest],
        [older, partial, stale, arrivedDuringRead],
        [older, partial, stale],
      ),
    ).toEqual([older, authoritative, latest, arrivedDuringRead]);
  });

  test("does not let a history snapshot captured during an active turn replace live output", () => {
    const user = {
      id: "codex-user-user-1",
      role: "user" as const,
      timestamp: "2026-09-10T10:00:00.000Z",
      blocks: [{ type: "text", text: "do the work" }],
    };
    const historyPartial = {
      id: "codex-agent-agent-1",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:00:01.000Z",
      blocks: [{ type: "text", text: "starting" }],
    };
    const liveComplete = {
      ...historyPartial,
      blocks: [{ type: "text", text: "starting and now complete" }],
    };
    const earlyUsage = {
      id: "codex-usage-turn-1-10",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:00:02.000Z",
      tokenUsage: {
        input: 100_000,
        cachedInput: 90_000,
        cacheWriteInput: 0,
        output: 1_000,
        reasoningOutput: 100,
        total: 101_000,
      },
      blocks: [],
    };
    const finalUsage = {
      id: "codex-usage-turn-1-20",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:00:03.000Z",
      tokenUsage: {
        input: 120_000,
        cachedInput: 110_000,
        cacheWriteInput: 0,
        output: 2_000,
        reasoningOutput: 200,
        total: 122_000,
      },
      blocks: [],
    };
    const finalReply = {
      id: "codex-agent-agent-2",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:00:04.000Z",
      blocks: [{ type: "text", text: "done" }],
    };

    expect(
      reconcileCodexAppHistoryMessages(
        [user, historyPartial, finalReply],
        [user, liveComplete, earlyUsage, finalUsage, finalReply],
        [user, liveComplete, earlyUsage],
        { historySnapshotCapturedDuringActiveTurn: true },
      ),
    ).toEqual([user, liveComplete, earlyUsage, finalUsage, finalReply]);
  });

  test("does not let a stale post-completion history snapshot erase the live-completed turn", () => {
    const previousUser = {
      id: "previous-user",
      role: "user" as const,
      timestamp: "2026-09-10T09:00:00.000Z",
      blocks: [{ type: "text", text: "previous turn" }],
    };
    const completedUser = {
      id: "completed-user",
      role: "user" as const,
      timestamp: "2026-09-10T10:00:00.000Z",
      blocks: [{ type: "text", text: "latest turn" }],
    };
    const completedReply = {
      id: "completed-reply",
      role: "assistant" as const,
      timestamp: "2026-09-10T10:00:08.000Z",
      blocks: [{ type: "text", text: "latest answer" }],
    };

    expect(
      reconcileCodexAppHistoryMessages(
        [previousUser],
        [previousUser, completedUser, completedReply],
        [previousUser, completedUser, completedReply],
        { preserveLiveProjection: true },
      ),
    ).toEqual([previousUser, completedUser, completedReply]);
  });

  test("inserts a canonical user row before its live response while preserving live-only usage", () => {
    const canonicalUser = {
      id: "codex-user-user-1",
      role: "user" as const,
      timestamp: "2026-09-23T07:56:52.190Z",
      blocks: [{ type: "text", text: "just answer" }],
    };
    const response = {
      id: "codex-agent-agent-1",
      role: "assistant" as const,
      timestamp: "2026-09-23T07:56:57.156Z",
      blocks: [{ type: "text", text: "the answer" }],
    };
    const usage = {
      id: "codex-usage-turn-1-134",
      role: "assistant" as const,
      timestamp: "2026-09-23T07:56:57.158Z",
      tokenUsage: {
        input: 100,
        cachedInput: 90,
        cacheWriteInput: 0,
        output: 10,
        reasoningOutput: 0,
        total: 110,
      },
      blocks: [],
    };

    expect(
      reconcileCodexAppHistoryMessages(
        [canonicalUser, response],
        [response, usage],
        [response, usage],
        { preserveLiveProjection: true },
      ),
    ).toEqual([canonicalUser, response, usage]);
  });

  test("keeps a new optimistic turn after a late prior-turn completion refresh", () => {
    const previousUser = {
      id: "previous-user",
      role: "user" as const,
      timestamp: "2026-10-01T10:00:00.000Z",
      blocks: [{ type: "text" as const, text: "do the previous work" }],
    };
    const previousProgress = {
      id: "previous-progress",
      role: "assistant" as const,
      timestamp: "2026-10-01T10:00:01.000Z",
      blocks: [{ type: "thinking" as const, text: "working" }],
    };
    const previousReply = {
      id: "previous-reply",
      role: "assistant" as const,
      timestamp: "2026-10-01T10:00:08.000Z",
      blocks: [{ type: "text" as const, text: "previous answer" }],
    };
    const optimisticNextUser = {
      id: "codex-optimistic-user-next",
      role: "user" as const,
      timestamp: "2026-10-01T10:00:09.000Z",
      optimisticAfterMessageId: previousProgress.id,
      optimisticAfterMessageIndex: 1,
      blocks: [{ type: "text" as const, text: "next request" }],
    };

    const completedPriorTurn = reconcileCodexAppHistoryMessages(
      [previousUser, previousProgress, previousReply],
      [previousUser, previousProgress],
      [previousUser, previousProgress],
      { preserveLiveProjection: true },
    );
    const projected = mergeVisualSessionMessages(completedPriorTurn, [
      optimisticNextUser,
    ]);

    expect(
      projected.map((message) => ({
        role: message.role,
        text: message.blocks[0]?.text,
      })),
    ).toEqual([
      { role: "user", text: "do the previous work" },
      { role: "assistant", text: "working" },
      { role: "assistant", text: "previous answer" },
      { role: "user", text: "next request" },
    ]);
    expect(
      buildVisualTranscriptItems(projected).map((item) => item.kind),
    ).toEqual(["message", "work", "message", "message"]);
  });

  test("reads turn identities from an app-server history page", () => {
    expect(
      codexAppHistoryTurnIds({
        turns: [
          { id: "turn-completed", status: "completed" },
          { id: "turn-active", status: "inProgress" },
          null,
          { status: "completed" },
        ],
      }),
    ).toEqual(new Set(["turn-completed", "turn-active"]));
    expect(codexAppHistoryTurnIds({ turns: "invalid" })).toEqual(new Set());
  });

  test("keeps older loaded turns before a non-overlapping latest refresh", () => {
    const older = {
      id: "older",
      timestamp: "2026-09-10T09:00:00.000Z",
      blocks: [{ type: "text", text: "older" }],
    };
    const latest = {
      id: "latest",
      timestamp: "2026-09-10T10:00:00.000Z",
      blocks: [{ type: "text", text: "latest" }],
    };

    expect(reconcileCodexAppHistoryMessages([latest], [older])).toEqual([
      older,
      latest,
    ]);
  });
});

function stripTimestamps(messages: Array<{ timestamp?: string }>): unknown[] {
  return messages.map(({ timestamp: _timestamp, ...message }) => message);
}

function visualContract(
  items: ReturnType<typeof buildVisualTranscriptItems>,
): unknown[] {
  return items.map((item) => {
    if (item.kind === "message") {
      return {
        kind: item.kind,
        role: item.message.role,
        blockTypes: item.blocks.map((block) => block.type),
      };
    }
    if (item.kind === "marker") {
      return { kind: item.kind, markerKind: item.markerKind };
    }
    return {
      kind: item.kind,
      open: item.open,
      entryBlocks: item.entries.map((entry) =>
        entry.blocks.map((block) => ({
          type: block.type,
          toolName: block.toolName,
          toolUseId: block.toolUseId,
        })),
      ),
    };
  });
}


test("external MCP notification output stays a tool result in native Codex live and history views", () => {
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri: "treetop://terminals/ssh/output" } });
  const item = { type: "functionCallOutput", id: "external-event", namespace: "treetop", name: "resource_notification", output: notification };
  const event: CodexAppEvent = { kind: "notification", method: "item/completed", params: { item }, threadId: "native", turnId: "event-turn", receivedAt: "2026-11-03T12:00:00Z" };
  const result = codexLiveToolResultFromEvent(event);
  expect(result).toMatchObject({ toolName: "resource_notification", text: notification });
  expect(codexLiveToolUseFromEvent(event)).toBeNull();
  const history = codexAppHistoryMessagesFromThread({ id: "native", turns: [{ id: "event-turn", items: [item] }] });
  expect(history).toHaveLength(1);
  expect(history[0]?.role).not.toBe("user");
  expect(JSON.stringify(history)).toContain("notifications/resources/updated");
});
