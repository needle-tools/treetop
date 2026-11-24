/**
 * CHARACTERIZATION TESTS — session source routing logic from App.svelte
 *
 * Extraction landed (step 2): the real implementations live in
 * packages/ui/src/session-source-routing.ts. These tests now exercise
 * the real module directly — the shims have been replaced with imports.
 *
 * If all assertions pass, the extraction is proven behaviour-preserving.
 *
 * Shims were written against App.svelte as of commit 500dc78 (ui: extract
 * toast system from App.svelte into testable toast-manager.ts).
 */

import { test, expect, describe } from "bun:test";
import { applySessionSurfacePreference } from "../src/storage";
import {
  resolveTermId,
  applyBackgroundRestoreDecision,
  rememberCommandPositions,
  reorderSessionColumns,
  isOpenInWt,
  isInspectorSessionSource,
  normalizeSessionForOpen,
  shellToSession,
  shellSourceToDismiss,
  moveSessionStateKey,
  canResumeVisualSurface,
  resumeTargetForSessionSurface,
  commandTerminalForSource,
  shouldForgetCommandTerminalOnExit,
  openSessionHasDockActivity,
  openSessionHasLiveTerminal,
  sidebarDockRows,
  reconcileLiveAgentTerminals,
  selectDormantTuiSources,
  selectSessionsForBackgroundSpawn,
  shouldHoldOffscreenAttachedTerminal,
  shouldMountNewSessionTerminal,
  shouldMountTerminalView,
  shouldRenderSessionReadBody,
  shouldApplyTranscriptSessionOverride,
  subagentSessionTarget,
  visibleSubagentParentContext,
  type AgentSession,
  type ShellRecord,
  type OpenSession,
  type Repo,
} from "../src/session-source-routing";

// ===========================================================================
// Tests
// ===========================================================================

describe("sidebarDockRows", () => {
  test("preserves rendered lane order", () => {
    const rows = [
      { key: "repo-b|wt-2", wt: { path: "/wt/2" } },
      { key: "repo-a|wt-1", wt: { path: "/wt/1" } },
      { key: "repo-c|wt-3", wt: { path: "/wt/3" } },
    ];

    expect(sidebarDockRows(rows, {}).map((row) => row.key)).toEqual([
      "repo-b|wt-2",
      "repo-a|wt-1",
      "repo-c|wt-3",
    ]);
  });

  test("omits folded and placeholder lanes", () => {
    const rows = [
      { key: "repo-a|wt-1", wt: { path: "/wt/1" } },
      { key: "repo-a|wt-2", wt: { path: "/wt/2" } },
      { key: "repo-b|none", wt: null },
      { key: "repo-c|wt-3", wt: { path: "/wt/3" } },
    ];

    expect(
      sidebarDockRows(rows, { "repo-a|wt-2": true }).map((row) => row.key),
    ).toEqual(["repo-a|wt-1", "repo-c|wt-3"]);
  });
});

describe("isInspectorSessionSource", () => {
  test("uses one bounded lane contract for artifact and context inspectors", () => {
    expect(isInspectorSessionSource("__artifacts__:session")).toBe(true);
    expect(isInspectorSessionSource("__context_view__:session|source")).toBe(true);
    expect(isInspectorSessionSource("__history__:repo")).toBe(false);
  });
});

describe("commandTerminalForSource", () => {
  test("identifies an exited internal-command terminal for shared cleanup", () => {
    const commands = new Map([
      [
        "serve-fastvid",
        { wtPath: "/repo/fastvid", source: "__attached__:shell:t_dev" },
      ],
      [
        "test-fastvid",
        { wtPath: "/repo/fastvid", source: "__attached__:shell:t_test" },
      ],
    ]);

    expect(
      commandTerminalForSource(commands, "__attached__:shell:t_dev"),
    ).toEqual({
      linkId: "serve-fastvid",
      entry: { wtPath: "/repo/fastvid", source: "__attached__:shell:t_dev" },
    });
    expect(
      commandTerminalForSource(commands, "__attached__:shell:t_shell"),
    ).toBeUndefined();
  });
});

describe("shouldForgetCommandTerminalOnExit", () => {
  test("auto-closes only successful internal commands", () => {
    const command = {
      linkId: "test-fastvid",
      entry: { wtPath: "/repo/fastvid", source: "__attached__:shell:t_test" },
    };
    expect(shouldForgetCommandTerminalOnExit(command, { code: 0 })).toBe(true);
    expect(shouldForgetCommandTerminalOnExit(command, { code: 1 })).toBe(false);
    expect(shouldForgetCommandTerminalOnExit(command, { code: 130 })).toBe(false);
    expect(shouldForgetCommandTerminalOnExit(undefined, { code: 0 })).toBe(false);
  });
});

describe("shouldRenderSessionReadBody", () => {
  test("keeps the last complete live projection visible while offscreen events catch up", () => {
    expect(
      shouldRenderSessionReadBody({
        mode: "read",
        nearViewport: true,
        transcriptOverride: false,
        liveAppHistorySource: true,
        hasDeferredVisualEvents: true,
      }),
    ).toBe(true);
    expect(
      shouldRenderSessionReadBody({
        mode: "read",
        nearViewport: true,
        transcriptOverride: false,
        liveAppHistorySource: true,
        hasDeferredVisualEvents: false,
      }),
    ).toBe(true);
  });

  test("does not let live catch-up state hide supplied transcript playback", () => {
    expect(
      shouldRenderSessionReadBody({
        mode: "read",
        nearViewport: false,
        transcriptOverride: true,
        liveAppHistorySource: false,
        hasDeferredVisualEvents: true,
      }),
    ).toBe(true);
  });

  test("still defers an ordinary read body while its panel is offscreen", () => {
    expect(
      shouldRenderSessionReadBody({
        mode: "read",
        nearViewport: false,
        transcriptOverride: false,
        liveAppHistorySource: false,
        hasDeferredVisualEvents: false,
      }),
    ).toBe(false);
  });
});

describe("shouldApplyTranscriptSessionOverride", () => {
  test("treats a new immutable transcript snapshot as an update even when its message count is unchanged", () => {
    const previous = { messages: [{ id: "turn-1", text: "old tail" }] };
    const next = { messages: [{ id: "turn-1", text: "new tail" }] };

    expect(previous.messages.length).toBe(next.messages.length);
    expect(shouldApplyTranscriptSessionOverride(previous, next)).toBe(true);
    expect(shouldApplyTranscriptSessionOverride(next, next)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveTermId
// ---------------------------------------------------------------------------

describe("resolveTermId", () => {
  test("__attached__:shell:<termId> → returns termId from suffix", () => {
    expect(resolveTermId({ source: "__attached__:shell:abc123" }, {})).toBe(
      "abc123",
    );
  });

  test("__attached__:claude:<termId> → returns termId (any agent suffix)", () => {
    expect(resolveTermId({ source: "__attached__:claude:xyz789" }, {})).toBe(
      "xyz789",
    );
  });

  test("__new__:<key> in newTermIds → returns the mapped termId", () => {
    const newTermIds = { "__new__:shell:1": "term-42" };
    expect(resolveTermId({ source: "__new__:shell:1" }, newTermIds)).toBe(
      "term-42",
    );
  });

  test("__new__:<key> NOT in newTermIds → returns undefined", () => {
    expect(
      resolveTermId({ source: "__new__:shell:missing" }, {}),
    ).toBeUndefined();
  });

  test("real JSONL path source → returns undefined (no termId to extract)", () => {
    expect(
      resolveTermId({ source: "/workspace/.claude/sessions/abc.jsonl" }, {}),
    ).toBeUndefined();
  });

  test("__transcript__:shell:termId → returns undefined (not an attached/new source)", () => {
    expect(
      resolveTermId({ source: "__transcript__:shell:tid99" }, {}),
    ).toBeUndefined();
  });

  test("__new__: prefix but empty newTermIds map → undefined", () => {
    expect(resolveTermId({ source: "__new__:claude:" }, {})).toBeUndefined();
  });

  // Edge: .split(":").pop() on a source with many colons returns last segment
  test("__attached__: with colons in the termId-like segment → last split wins", () => {
    // This matches the real code: s.source.split(":").pop()
    // So "__attached__:shell:foo:bar" would give "bar"
    expect(resolveTermId({ source: "__attached__:shell:foo:bar" }, {})).toBe(
      "bar",
    );
  });
});

// ---------------------------------------------------------------------------
// isOpenInWt
// ---------------------------------------------------------------------------

describe("isOpenInWt", () => {
  const sessions: OpenSession[] = [
    { agent: "claude", source: "/ws/.claude/sessions/abc.jsonl" },
    { agent: "shell", source: "__attached__:shell:term1" },
    { agent: "ollama", source: "__transcript__:ollama:olm1" },
  ];
  const openSessionsByWt: Record<string, OpenSession[]> = {
    "/home/user/project": sessions,
    "/home/user/project2": [],
  };

  test("source present in the worktree → true", () => {
    expect(
      isOpenInWt(
        "/home/user/project",
        "/ws/.claude/sessions/abc.jsonl",
        openSessionsByWt,
      ),
    ).toBe(true);
  });

  test("shell source present → true", () => {
    expect(
      isOpenInWt(
        "/home/user/project",
        "__attached__:shell:term1",
        openSessionsByWt,
      ),
    ).toBe(true);
  });

  test("ollama transcript source present → true", () => {
    expect(
      isOpenInWt(
        "/home/user/project",
        "__transcript__:ollama:olm1",
        openSessionsByWt,
      ),
    ).toBe(true);
  });

  test("source not in the worktree → false", () => {
    expect(
      isOpenInWt(
        "/home/user/project",
        "__attached__:shell:term999",
        openSessionsByWt,
      ),
    ).toBe(false);
  });

  test("correct source but wrong worktree path → false", () => {
    expect(
      isOpenInWt(
        "/home/user/project2",
        "/ws/.claude/sessions/abc.jsonl",
        openSessionsByWt,
      ),
    ).toBe(false);
  });

  test("worktree path absent from map → false (treated as empty list)", () => {
    expect(
      isOpenInWt(
        "/nonexistent/wt",
        "__attached__:shell:term1",
        openSessionsByWt,
      ),
    ).toBe(false);
  });

  test("empty session list for worktree → false", () => {
    expect(
      isOpenInWt(
        "/home/user/project2",
        "/ws/.claude/sessions/abc.jsonl",
        openSessionsByWt,
      ),
    ).toBe(false);
  });
});

describe("moveSessionStateKey", () => {
  test("moves a transient state value from synthetic source to canonical source", () => {
    const before = { "__new__:claude:abc": true, other: false };
    expect(
      moveSessionStateKey(before, "__new__:claude:abc", "/real.jsonl"),
    ).toEqual({
      "/real.jsonl": true,
      other: false,
    });
  });

  test("deletes the old key without clobbering an existing canonical value", () => {
    const before = {
      "__new__:claude:abc": true,
      "/real.jsonl": false,
    };
    expect(
      moveSessionStateKey(before, "__new__:claude:abc", "/real.jsonl"),
    ).toEqual({
      "/real.jsonl": false,
    });
  });

  test("returns the same object when there is no old key to move", () => {
    const before = { "/real.jsonl": true };
    expect(
      moveSessionStateKey(before, "__new__:claude:abc", "/real.jsonl"),
    ).toBe(before);
  });

  test("no-ops when source and destination are identical", () => {
    const before = { "/real.jsonl": true };
    expect(moveSessionStateKey(before, "/real.jsonl", "/real.jsonl")).toBe(
      before,
    );
  });
});

describe("reconcileLiveAgentTerminals", () => {
  test("adopts a resolved identity on the exact already-mounted transient attachment", () => {
    const before = {"/repo":[{agent:"codex",source:"__new__:codex:client",attachTermId:"terminal",mode:"terminal"}]} as Record<string,OpenSession[]>;
    const after = reconcileLiveAgentTerminals(before,[],[
      {id:"terminal",agent:"codex",cwd:"/repo",ownerId:"real-session"},
    ]);
    expect(after["/repo"]![0]).toMatchObject({source:"__new__:codex:client",attachTermId:"terminal",mode:"terminal",resumeSessionId:"real-session"});
    expect(reconcileLiveAgentTerminals(after,[],[{id:"terminal",agent:"codex",cwd:"/repo",ownerId:"real-session"}])).toBe(after);
  });
  test("preserves a verified broker attachment when its owner is still synthetic", () => {
    const before: Record<string, OpenSession[]> = { "/fastvid": [{ agent: "codex", source: "/session.jsonl", resumeSessionId: "session", mode: "terminal", attachTermId: "original" }] };
    const after = reconcileLiveAgentTerminals(before, [], [
      { id: "original", ownerId: "__new__:codex:temporary", cwd: "/fastvid", agent: "codex" },
      { id: "duplicate", ownerId: "session", cwd: "/fastvid", agent: "codex" },
    ]);
    expect(after["/fastvid"]?.[0]?.attachTermId).toBe("original");
    expect(selectSessionsForBackgroundSpawn(after, {
      liveTerminalIds: new Set(["original", "duplicate"]), inFlight: new Set(), newTermIds: {},
    })).toEqual([]);
  });
  test("does not reuse an attachment that belongs to a different resolved conversation", () => {
    const before: Record<string, OpenSession[]> = { "/fastvid": [{ agent: "codex", source: "/session.jsonl", resumeSessionId: "session", mode: "terminal", attachTermId: "wrong" }] };
    const after = reconcileLiveAgentTerminals(before, [], [
      { id: "wrong", ownerId: "other-session", cwd: "/fastvid", agent: "codex" },
      { id: "correct", ownerId: "session", cwd: "/fastvid", agent: "codex" },
    ]);
    expect(after["/fastvid"]?.[0]?.attachTermId).toBe("correct");
  });
  const wtPath = "/repo/fastvid";
  const source = "/Users/me/.codex/sessions/rollout-019e975e.jsonl";
  const repos: Repo[] = [
    {
      worktrees: [
        {
          path: wtPath,
          agents: [
            {
              agent: "codex",
              cwd: wtPath,
              lastActive: "2026-06-17T09:59:15.736Z",
              sessionId: "019e975e-33cc-7773-98fc-dc3d13033869",
              source,
              manualTitle: "Correctness of outputs",
            },
          ],
        },
      ],
    },
  ];

  test("attaches an open JSONL session to its live terminal by session owner", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [{ agent: "codex", source }],
    };
    const after = reconcileLiveAgentTerminals(before, repos, [
      {
        id: "t_live_fastvid",
        ownerId: "019e975e-33cc-7773-98fc-dc3d13033869",
        cwd: wtPath,
        agent: "codex",
      },
    ]);

    expect(after[wtPath]?.[0]).toMatchObject({
      agent: "codex",
      source,
      mode: "terminal",
      attachTermId: "t_live_fastvid",
    });
  });

  test("replaces a stale attachTermId with the currently live terminal", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [
        {
          agent: "codex",
          source,
          mode: "terminal",
          attachTermId: "t_old_dead",
        },
      ],
    };
    const after = reconcileLiveAgentTerminals(before, repos, [
      {
        id: "t_live_fastvid",
        ownerId: "019e975e-33cc-7773-98fc-dc3d13033869",
        cwd: wtPath,
        agent: "codex",
      },
    ]);

    expect(after[wtPath]?.[0]?.attachTermId).toBe("t_live_fastvid");
  });

  test("reattaches a preassigned but not-yet-discovered claude session", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [
        {
          agent: "claude",
          source: "__new__:claude:client-key",
          preassignedSessionId: "11111111-2222-3333-4444-555555555555",
        },
      ],
    };
    const after = reconcileLiveAgentTerminals(before, repos, [
      {
        id: "t_live_claude",
        ownerId: "11111111-2222-3333-4444-555555555555",
        cwd: wtPath,
        agent: "claude",
      },
    ]);

    expect(after[wtPath]?.[0]).toMatchObject({
      agent: "claude",
      source: "__new__:claude:client-key",
      mode: "terminal",
      attachTermId: "t_live_claude",
      preassignedSessionId: "11111111-2222-3333-4444-555555555555",
    });
    expect(after[wtPath]?.[0]?.resumeSessionId).toBeUndefined();
  });

  test("reattaches a not-yet-discovered codex session by synthetic owner", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [
        {
          agent: "codex",
          source: "__new__:codex:client-key",
        },
      ],
    };
    const after = reconcileLiveAgentTerminals(before, repos, [
      {
        id: "t_live_codex",
        ownerId: "__new__:codex:client-key",
        cwd: wtPath,
        agent: "codex",
      },
    ]);

    expect(after[wtPath]?.[0]).toMatchObject({
      agent: "codex",
      source: "__new__:codex:client-key",
      mode: "terminal",
      attachTermId: "t_live_codex",
    });
    expect(after[wtPath]?.[0]?.resumeSessionId).toBeUndefined();
  });

  test("reattaches a stamped codex transient whose live PTY still has the synthetic owner", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [
        {
          agent: "codex",
          source: "__new__:codex:client-key",
          resumeSessionId: "codex-real-session",
        },
      ],
    };
    const after = reconcileLiveAgentTerminals(before, repos, [
      {
        id: "t_live_codex",
        ownerId: "__new__:codex:client-key",
        cwd: wtPath,
        agent: "codex",
      },
    ]);

    expect(after[wtPath]?.[0]).toMatchObject({
      agent: "codex",
      source: "__new__:codex:client-key",
      resumeSessionId: "codex-real-session",
      mode: "terminal",
      attachTermId: "t_live_codex",
    });
  });

  test("does not attach a terminal from another worktree", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [{ agent: "codex", source }],
    };

    expect(
      reconcileLiveAgentTerminals(before, repos, [
        {
          id: "t_other",
          ownerId: "019e975e-33cc-7773-98fc-dc3d13033869",
          cwd: "/repo/other",
          agent: "codex",
        },
      ]),
    ).toBe(before);
  });

  test("ignores shell terminals", () => {
    const before: Record<string, OpenSession[]> = {
      [wtPath]: [{ agent: "codex", source }],
    };

    expect(
      reconcileLiveAgentTerminals(before, repos, [
        {
          id: "t_shell",
          ownerId: "019e975e-33cc-7773-98fc-dc3d13033869",
          cwd: wtPath,
          agent: "shell",
        },
      ]),
    ).toBe(before);
  });
});

test("background restores yield while a visible terminal still needs its PTY", () => {
  const sessions:Record<string,OpenSession[]>={"/repo":[
    {agent:"codex",source:"visible",mode:"terminal",resumeSessionId:"v"},
    {agent:"codex",source:"hidden",mode:"terminal",resumeSessionId:"h"},
  ]};
  const options={liveTerminalIds:new Set<string>(),inFlight:new Set<string>(),newTermIds:{},visibleSources:new Set(["visible"])};
  expect(selectSessionsForBackgroundSpawn(sessions,options)).toEqual([]);
  sessions["/repo"]![0]!.attachTermId="running";options.liveTerminalIds.add("running");
  expect(selectSessionsForBackgroundSpawn(sessions,options).map(row=>row.source)).toEqual(["hidden"]);
});

test("a running broker session is never classified dormant from old transcript activity", () => {
  const sessions:Record<string,OpenSession[]>={"/repo":[
    {agent:"codex",source:"running",mode:"terminal",resumeSessionId:"r"},
    {agent:"codex",source:"stopped",mode:"terminal",resumeSessionId:"s"},
  ]};
  expect([...selectDormantTuiSources(sessions,new Map([["running",1],["stopped",1]]),{
    now:1_000_000,idleMs:1000,alwaysLiveCount:0,liveSources:new Set(["running"]),
  })]).toEqual(["stopped"]);
});

describe("selectSessionsForBackgroundSpawn", () => {
  const wtPath = "/repo/needle-cloud";
  const otherWt = "/repo/fastvid";
  const restorable = (
    source: string,
    extra: Partial<OpenSession> = {},
  ): OpenSession => ({
    agent: "claude",
    source,
    mode: "terminal",
    resumeSessionId: source,
    ...extra,
  });

  test("picks a terminal-mode session with a resumeSessionId and no live PTY", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-a")],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: {},
      }),
    ).toEqual([
      {
        wtPath,
        source: "sid-a",
        agent: "claude",
        resumeSessionId: "sid-a",
      },
    ]);
  });

  test("forwards claude model/effort overrides", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [
        restorable("sid-a", { claudeModel: "opus", claudeEffort: "high" }),
      ],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: {},
      })[0],
    ).toMatchObject({ claudeModel: "opus", claudeEffort: "high" });
  });

  test("forwards codex model overrides", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [
        restorable("sid-cx", { agent: "codex", codexModel: "gpt-5.4" }),
      ],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: {},
      })[0],
    ).toMatchObject({ agent: "codex", codexModel: "gpt-5.4" });
  });

  test("resumes codex sessions too", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-cx", { agent: "codex" })],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: {},
      })[0]?.agent,
    ).toBe("codex");
  });

  test("skips sessions already attached to a live PTY", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-a", { attachTermId: "t_live" })],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(["t_live"]),
        inFlight: new Set(),
        newTermIds: {},
      }),
    ).toEqual([]);
  });

  test("re-spawns a session whose persisted attachTermId is dead", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-a", { attachTermId: "t_dead" })],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(["t_other"]),
        inFlight: new Set(),
        newTermIds: {},
      }),
    ).toHaveLength(1);
  });

  test("skips a source whose column already spawned its own PTY", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-a")],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: { "sid-a": "t_col_spawned" },
      }),
    ).toEqual([]);
  });

  test("skips sources already in flight (no double spawn)", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-a")],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(["sid-a"]),
        newTermIds: {},
      }),
    ).toEqual([]);
  });

  test("ignores read-mode sessions, shells, and sessions without a resume id", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [
        { agent: "claude", source: "read-a", resumeSessionId: "read-a" }, // no mode
        restorable("noresume", { resumeSessionId: undefined }),
        { agent: "shell", source: "shell-a", mode: "terminal" },
        { agent: "files", source: "files-a", mode: "terminal" },
      ],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: {},
      }),
    ).toEqual([]);
  });

  test("collects restorable sessions across worktrees in iteration order", () => {
    const byWt: Record<string, OpenSession[]> = {
      [wtPath]: [restorable("sid-a"), restorable("sid-b")],
      [otherWt]: [restorable("sid-c")],
    };
    expect(
      selectSessionsForBackgroundSpawn(byWt, {
        liveTerminalIds: new Set(),
        inFlight: new Set(),
        newTermIds: {},
      }).map((c) => c.source),
    ).toEqual(["sid-a", "sid-b", "sid-c"]);
  });
});

describe("openSessionHasLiveTerminal", () => {
  test("real JSONL terminal mode is not live without a live attachTermId", () => {
    expect(
      openSessionHasLiveTerminal(
        {
          agent: "codex",
          source: "/agents/codex.jsonl",
          mode: "terminal",
          attachTermId: "t_dead",
        },
        { liveTerminalIds: new Set(["t_other"]), newTermIds: {} },
      ),
    ).toBe(false);
  });

  test("real JSONL terminal mode is live when its attached PTY is live", () => {
    expect(
      openSessionHasLiveTerminal(
        {
          agent: "codex",
          source: "/agents/codex.jsonl",
          mode: "terminal",
          attachTermId: "t_live",
        },
        { liveTerminalIds: new Set(["t_live"]), newTermIds: {} },
      ),
    ).toBe(true);
  });

  test("read-mode JSONL is not a live terminal even if a stale attach id remains", () => {
    expect(
      openSessionHasLiveTerminal(
        {
          agent: "codex",
          source: "/agents/codex.jsonl",
          attachTermId: "t_live",
        },
        { liveTerminalIds: new Set(["t_live"]), newTermIds: {} },
      ),
    ).toBe(false);
  });

  test("attached synthetic sessions require the referenced PTY to be live", () => {
    expect(
      openSessionHasLiveTerminal(
        { agent: "shell", source: "__attached__:shell:t_live" },
        { liveTerminalIds: new Set(["t_live"]), newTermIds: {} },
      ),
    ).toBe(true);
    expect(
      openSessionHasLiveTerminal(
        { agent: "shell", source: "__attached__:shell:t_dead" },
        { liveTerminalIds: new Set(["t_live"]), newTermIds: {} },
      ),
    ).toBe(false);
  });

  test("__new__ sessions count as starting until a term id is known", () => {
    expect(
      openSessionHasLiveTerminal(
        { agent: "codex", source: "__new__:codex:abc" },
        { liveTerminalIds: new Set(), newTermIds: {} },
      ),
    ).toBe(true);
  });

  test("__new__ sessions with a known term id follow the live terminal set", () => {
    expect(
      openSessionHasLiveTerminal(
        { agent: "codex", source: "__new__:codex:abc" },
        {
          liveTerminalIds: new Set(["t_live"]),
          newTermIds: { "__new__:codex:abc": "t_live" },
        },
      ),
    ).toBe(true);
    expect(
      openSessionHasLiveTerminal(
        { agent: "codex", source: "__new__:codex:abc" },
        {
          liveTerminalIds: new Set(["t_other"]),
          newTermIds: { "__new__:codex:abc": "t_dead" },
        },
      ),
    ).toBe(false);
  });

  test("transient exited state wins over otherwise-live terminal evidence", () => {
    expect(
      openSessionHasLiveTerminal(
        {
          agent: "codex",
          source: "/agents/codex.jsonl",
          mode: "terminal",
          attachTermId: "t_live",
        },
        {
          liveTerminalIds: new Set(["t_live"]),
          newTermIds: {},
          transientExited: { "/agents/codex.jsonl": true },
        },
      ),
    ).toBe(false);
  });
});

describe("openSessionHasDockActivity", () => {
  test("keeps an idle live Codex app-server pane active without pretending it is working", () => {
    expect(
      openSessionHasDockActivity(
        {
          agent: "codex",
          source: "__codex_app__:019ed710",
        },
        {
          liveTerminalIds: new Set(),
          newTermIds: {},
        },
      ),
    ).toBe(true);
  });

  test("keeps a working visual app-server session active without a live PTY", () => {
    expect(
      openSessionHasDockActivity(
        {
          agent: "codex",
          source: "__codex_app__:019ed710",
        },
        {
          liveTerminalIds: new Set(),
          newTermIds: {},
          transientWorking: { "__codex_app__:019ed710": true },
        },
      ),
    ).toBe(true);
  });

  test("keeps an awaiting visual app-server session active without a live PTY", () => {
    expect(
      openSessionHasDockActivity(
        {
          agent: "codex",
          source: "__codex_app__:019ed710",
        },
        {
          liveTerminalIds: new Set(),
          newTermIds: {},
          transientAwaiting: { "__codex_app__:019ed710": true },
        },
      ),
    ).toBe(true);
  });

  test("idle read-mode history remains inactive without visual activity", () => {
    expect(
      openSessionHasDockActivity(
        {
          agent: "codex",
          source: "/agents/codex.jsonl",
        },
        {
          liveTerminalIds: new Set(),
          newTermIds: {},
        },
      ),
    ).toBe(false);
  });

  test("transient exited state wins over visual activity", () => {
    expect(
      openSessionHasDockActivity(
        {
          agent: "codex",
          source: "__codex_app__:019ed710",
        },
        {
          liveTerminalIds: new Set(),
          newTermIds: {},
          transientWorking: { "__codex_app__:019ed710": true },
          transientExited: { "__codex_app__:019ed710": true },
        },
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// normalizeSessionForOpen
// ---------------------------------------------------------------------------

describe("normalizeSessionForOpen", () => {
  const wtPath = "/home/user/project";

  // Repos fixture: one worktree with one ollama agent whose sessionId
  // matches the JSONL basename and whose model is known.
  const repos: Repo[] = [
    {
      worktrees: [
        {
          path: wtPath,
          agents: [
            {
              agent: "ollama",
              cwd: wtPath,
              lastActive: "2024-01-01T00:00:00Z",
              source: "/workspace/ollama/tid-abc.jsonl",
              sessionId: "tid-abc",
              model: "llama3.2:3b",
              title: "Llama 3.2",
            } as AgentSession,
          ],
        },
      ],
    },
  ];

  // ---- Pass-through cases ----

  test("non-ollama agent with no matching session id → returned unchanged", () => {
    const s: OpenSession = {
      agent: "claude",
      source: "/ws/.claude/sessions/x.jsonl",
    };
    expect(normalizeSessionForOpen(wtPath, s, repos)).toBe(s);
  });

  test("claude JSONL source → stamps resumeSessionId from the worktree session index", () => {
    const localRepos: Repo[] = [
      {
        worktrees: [
          {
            path: wtPath,
            agents: [
              {
                agent: "claude",
                cwd: wtPath,
                lastActive: "2026-06-17T10:00:00Z",
                source: "/ws/.claude/sessions/x.jsonl",
                sessionId: "claude-sid-123",
              } as AgentSession,
            ],
          },
        ],
      },
    ];
    const s: OpenSession = {
      agent: "claude",
      source: "/ws/.claude/sessions/x.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, localRepos);
    expect(result).toEqual({
      agent: "claude",
      source: "/ws/.claude/sessions/x.jsonl",
      resumeSessionId: "claude-sid-123",
    });
  });

  test("codex JSONL source keeps an existing resumeSessionId", () => {
    const localRepos: Repo[] = [
      {
        worktrees: [
          {
            path: wtPath,
            agents: [
              {
                agent: "codex",
                cwd: wtPath,
                lastActive: "2026-06-17T10:00:00Z",
                source: "/ws/.codex/sessions/x.jsonl",
                sessionId: "newer-codex-sid",
              } as AgentSession,
            ],
          },
        ],
      },
    ];
    const s: OpenSession = {
      agent: "codex",
      source: "/ws/.codex/sessions/x.jsonl",
      resumeSessionId: "persisted-codex-sid",
    };
    expect(normalizeSessionForOpen(wtPath, s, localRepos)).toBe(s);
  });

  test("ollama but source starts with __transcript__: → returned unchanged", () => {
    const s: OpenSession = {
      agent: "ollama",
      source: "__transcript__:ollama:tid-abc",
    };
    expect(normalizeSessionForOpen(wtPath, s, repos)).toBe(s);
  });

  test("ollama but source starts with __new__: → returned unchanged", () => {
    const s: OpenSession = { agent: "ollama", source: "__new__:ollama:1" };
    expect(normalizeSessionForOpen(wtPath, s, repos)).toBe(s);
  });

  test("ollama but source starts with __attached__: → returned unchanged", () => {
    const s: OpenSession = {
      agent: "ollama",
      source: "__attached__:ollama:tid-abc",
    };
    expect(normalizeSessionForOpen(wtPath, s, repos)).toBe(s);
  });

  // ---- Translation cases ----

  test("ollama JSONL source → translates to __transcript__:ollama:<termId>", () => {
    const s: OpenSession = {
      agent: "ollama",
      source: "/workspace/ollama/tid-abc.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, repos);
    expect(result.source).toBe("__transcript__:ollama:tid-abc");
    expect(result.agent).toBe("ollama");
  });

  test("ollama JSONL with matching agent → ollamaModel is populated from model field", () => {
    const s: OpenSession = {
      agent: "ollama",
      source: "/workspace/ollama/tid-abc.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, repos);
    expect(result.ollamaModel).toBe("llama3.2:3b");
  });

  test("ollama JSONL with no matching agent in agents list → ollamaModel is undefined", () => {
    const s: OpenSession = {
      agent: "ollama",
      source: "/workspace/ollama/tid-unknown.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, repos);
    expect(result.source).toBe("__transcript__:ollama:tid-unknown");
    expect(result.ollamaModel).toBeUndefined();
  });

  test("ollama JSONL matched by source (not sessionId) → still translates correctly", () => {
    // Agent whose sessionId doesn't match but whose source does
    const localRepos: Repo[] = [
      {
        worktrees: [
          {
            path: wtPath,
            agents: [
              {
                agent: "ollama",
                cwd: wtPath,
                lastActive: "2024-01-01T00:00:00Z",
                source: "/workspace/ollama/tid-src.jsonl",
                sessionId: "something-else",
                model: "qwen3:8b",
              } as AgentSession,
            ],
          },
        ],
      },
    ];
    const s: OpenSession = {
      agent: "ollama",
      source: "/workspace/ollama/tid-src.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, localRepos);
    // termId derived from basename: tid-src
    expect(result.source).toBe("__transcript__:ollama:tid-src");
    expect(result.ollamaModel).toBe("qwen3:8b");
  });

  test("ollama JSONL with agent having no model → falls back to title", () => {
    const localRepos: Repo[] = [
      {
        worktrees: [
          {
            path: wtPath,
            agents: [
              {
                agent: "ollama",
                cwd: wtPath,
                lastActive: "2024-01-01T00:00:00Z",
                source: "/workspace/ollama/tid-xyz.jsonl",
                sessionId: "tid-xyz",
                // no model field
                title: "My Ollama Chat",
              } as AgentSession,
            ],
          },
        ],
      },
    ];
    const s: OpenSession = {
      agent: "ollama",
      source: "/workspace/ollama/tid-xyz.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, localRepos);
    expect(result.ollamaModel).toBe("My Ollama Chat");
  });

  test("empty source basename (edge case) → returned unchanged", () => {
    // source that splits to empty string — the real code returns s early
    const s: OpenSession = { agent: "ollama", source: "" };
    const result = normalizeSessionForOpen(wtPath, s, repos);
    // base.endsWith(".jsonl") is false → termId = "" → early return
    expect(result).toBe(s);
  });

  test("worktree not found in repos → still translates source, ollamaModel undefined", () => {
    const s: OpenSession = {
      agent: "ollama",
      source: "/workspace/ollama/tid-abc.jsonl",
    };
    // wrong worktree path
    const result = normalizeSessionForOpen("/nonexistent/wt", s, repos);
    expect(result.source).toBe("__transcript__:ollama:tid-abc");
    expect(result.ollamaModel).toBeUndefined();
  });

  test("Windows-style path separator (backslash) → basename extracted correctly", () => {
    // The real regex is /[\\/]/ so it handles both separators
    const s: OpenSession = {
      agent: "ollama",
      source: "C:\\workspace\\ollama\\tid-win.jsonl",
    };
    const result = normalizeSessionForOpen(wtPath, s, repos);
    expect(result.source).toBe("__transcript__:ollama:tid-win");
  });
});

// ---------------------------------------------------------------------------
// shellSourceToDismiss — decision logic only
//
// The SIDE EFFECT (calling dismissShellSource which writes to daemon KV) is
// NOT tested here — it stays in App.svelte's thin `dismissIfShell` wrapper.
// The pure decision (`shellSourceToDismiss`) lives in session-source-routing.ts
// and is tested below. Non-shell sources don't match any shell prefix → null.
// ---------------------------------------------------------------------------

describe("dismissIfShell — decision logic", () => {
  test("non-shell agent → null (nothing to dismiss)", () => {
    // source "/ws/x.jsonl" doesn't match any shell prefix → null
    expect(shellSourceToDismiss("/ws/x.jsonl", {})).toBeNull();
  });

  test("files agent → null (not a shell)", () => {
    // source "__files__:/some/path" doesn't match any shell prefix → null
    expect(shellSourceToDismiss("__files__:/some/path", {})).toBeNull();
  });

  test("shell + __attached__:shell:<id> → returns the source itself", () => {
    expect(shellSourceToDismiss("__attached__:shell:term1", {})).toBe(
      "__attached__:shell:term1",
    );
  });

  test("shell + __transcript__:shell:<id> → returns the source itself", () => {
    expect(shellSourceToDismiss("__transcript__:shell:term99", {})).toBe(
      "__transcript__:shell:term99",
    );
  });

  test("shell + __new__:shell: with termId in map → returns __attached__:shell:<termId>", () => {
    const newTermIds = { "__new__:shell:1": "term-mapped" };
    expect(shellSourceToDismiss("__new__:shell:1", newTermIds)).toBe(
      "__attached__:shell:term-mapped",
    );
  });

  test("shell + __new__:shell: NOT in map → null (no termId known, nothing to dismiss)", () => {
    expect(shellSourceToDismiss("__new__:shell:missing", {})).toBeNull();
  });

  test("shell + unknown source form → null (real code falls through without action)", () => {
    // A shell source that doesn't start with __attached__:, __transcript__:, or __new__:
    // The real function does nothing in that case → decision is null.
    expect(shellSourceToDismiss("/some/bare/path", {})).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// shellToSession
// ---------------------------------------------------------------------------

describe("shellToSession", () => {
  const baseShell: ShellRecord = {
    termId: "tid-shell-1",
    wt: "/home/user/project",
    spawnCwd: "/home/user/project",
    createdAt: "2024-01-01T10:00:00Z",
    alive: true,
  };

  test("alive shell → source is __attached__:shell:<termId>", () => {
    const result = shellToSession(baseShell);
    expect(result.source).toBe("__attached__:shell:tid-shell-1");
  });

  test("dead shell → source is __transcript__:shell:<termId>", () => {
    const result = shellToSession({ ...baseShell, alive: false });
    expect(result.source).toBe("__transcript__:shell:tid-shell-1");
  });

  test("agent is always 'shell'", () => {
    expect(shellToSession(baseShell).agent).toBe("shell");
  });

  test("cwd maps from sh.wt", () => {
    expect(shellToSession(baseShell).cwd).toBe("/home/user/project");
  });

  test("sessionId maps from sh.termId", () => {
    expect(shellToSession(baseShell).sessionId).toBe("tid-shell-1");
  });

  test("lastActive prefers sh.lastCmdTs over sh.createdAt", () => {
    const sh = { ...baseShell, lastCmdTs: "2024-06-01T12:00:00Z" };
    expect(shellToSession(sh).lastActive).toBe("2024-06-01T12:00:00Z");
  });

  test("lastActive falls back to sh.createdAt when lastCmdTs absent", () => {
    const sh = { ...baseShell, lastCmdTs: undefined };
    expect(shellToSession(sh).lastActive).toBe("2024-01-01T10:00:00Z");
  });

  test("title prefers sh.currentCwd over sh.spawnCwd", () => {
    const sh = { ...baseShell, currentCwd: "/home/user/project/subdir" };
    expect(shellToSession(sh).title).toBe("/home/user/project/subdir");
  });

  test("title falls back to sh.spawnCwd when currentCwd absent", () => {
    const sh = { ...baseShell, currentCwd: undefined };
    expect(shellToSession(sh).title).toBe("/home/user/project");
  });

  test("lastUserMessage maps from sh.lastCmd", () => {
    const sh = { ...baseShell, lastCmd: "bun test" };
    expect(shellToSession(sh).lastUserMessage).toBe("bun test");
  });

  test("lastUserMessage is undefined when sh.lastCmd absent", () => {
    const sh = { ...baseShell, lastCmd: undefined };
    expect(shellToSession(sh).lastUserMessage).toBeUndefined();
  });

  test("messageCount maps from sh.cmdCount", () => {
    const sh = { ...baseShell, cmdCount: 7 };
    expect(shellToSession(sh).messageCount).toBe(7);
  });

  test("messageCount is undefined when sh.cmdCount absent", () => {
    const sh = { ...baseShell, cmdCount: undefined };
    expect(shellToSession(sh).messageCount).toBeUndefined();
  });

  test("manualTitle maps from sh.manualTitle", () => {
    const sh = { ...baseShell, manualTitle: "My custom shell" };
    expect(shellToSession(sh).manualTitle).toBe("My custom shell");
  });

  test("manualTitle is undefined when sh.manualTitle absent", () => {
    expect(shellToSession(baseShell).manualTitle).toBeUndefined();
  });

  test("full dead shell with all optional fields populated", () => {
    const sh: ShellRecord = {
      termId: "t99",
      wt: "/repo/wt",
      spawnCwd: "/repo/wt",
      currentCwd: "/repo/wt/src",
      createdAt: "2024-01-01T00:00:00Z",
      alive: false,
      cmdCount: 3,
      lastCmd: "git status",
      lastCmdTs: "2024-01-02T08:00:00Z",
      manualTitle: "git wt",
    };
    const result = shellToSession(sh);
    expect(result).toEqual({
      agent: "shell",
      cwd: "/repo/wt",
      lastActive: "2024-01-02T08:00:00Z",
      source: "__transcript__:shell:t99",
      title: "/repo/wt/src",
      sessionId: "t99",
      lastUserMessage: "git status",
      messageCount: 3,
      manualTitle: "git wt",
    });
  });
});

describe("canResumeVisualSurface", () => {
  test("offers Resume for a stopped Codex transcript that can become visual", () => {
    expect(
      canResumeVisualSurface({
        agent: "codex",
        liveAppSurface: false,
        sessionId: "thread-1",
        hasVisualResume: true,
      }),
    ).toBe(true);
  });

  test("does not show Resume inside an already live-wired visual Codex pane", () => {
    expect(
      canResumeVisualSurface({
        agent: "codex",
        liveAppSurface: true,
        sessionId: "thread-1",
        hasVisualResume: true,
      }),
    ).toBe(false);
  });

  test("requires a resumable Codex session id and visual resume handler", () => {
    expect(
      canResumeVisualSurface({
        agent: "codex",
        liveAppSurface: false,
        sessionId: undefined,
        hasVisualResume: true,
      }),
    ).toBe(false);
    expect(
      canResumeVisualSurface({
        agent: "codex",
        liveAppSurface: false,
        sessionId: "thread-1",
        hasVisualResume: false,
      }),
    ).toBe(false);
    expect(
      canResumeVisualSurface({
        agent: "claude",
        liveAppSurface: false,
        sessionId: "thread-1",
        hasVisualResume: true,
      }),
    ).toBe(false);
  });
});

describe("resumeTargetForSessionSurface", () => {
  test("resumes a stopped Claude read surface in its terminal", () => {
    expect(
      resumeTargetForSessionSurface({
        agent: "claude",
        transcriptSurface: "read",
        sessionId: "38f728e5-8f73-4ac2-a4f1-1ea27064b179",
        hasCustomResume: false,
        liveAppSurface: false,
        hasVisualResume: false,
      }),
    ).toBe("terminal");
  });

  test("keeps stopped Codex read surfaces on the visual resume path", () => {
    expect(
      resumeTargetForSessionSurface({
        agent: "codex",
        transcriptSurface: "read",
        sessionId: "thread-1",
        hasCustomResume: false,
        liveAppSurface: false,
        hasVisualResume: true,
      }),
    ).toBe("visual");
  });

  test("does not offer resume without a supported target", () => {
    expect(
      resumeTargetForSessionSurface({
        agent: "claude",
        transcriptSurface: "read",
        sessionId: undefined,
        hasCustomResume: false,
        liveAppSurface: false,
        hasVisualResume: false,
      }),
    ).toBeNull();
  });
});

describe("subagentSessionTarget", () => {
  test("resolves legacy child paths to canonical IDs for live navigation, resume, and parent task context", () => {
    const parentTaskContext = { sourceKind: "app-server" as const, subagent: { id: "/root/reviewer", action: "spawn" as const, status: "running" as const, task: "Review the change." } };
    const target = subagentSessionTarget({ parentSource: "__codex_app__:parent", childId: "/root/reviewer", resolvedChildId: "canonical-child", transcriptSource: "/sessions/child.jsonl", parentTaskContext });
    expect(target).toMatchObject({ source: "__codex_app__:canonical-child", resumeSessionId: "canonical-child", parentTaskContext: { subagent: { id: "canonical-child", task: "Review the change." } } });
    expect(visibleSubagentParentContext(target?.parentTaskContext, "canonical-child", "app-server")?.task).toBe("Review the change.");
    expect(parentTaskContext.subagent.id).toBe("/root/reviewer");
    expect(subagentSessionTarget({ parentSource: "/sessions/parent.jsonl", childId: "/root/reviewer", resolvedChildId: "canonical-child", transcriptSource: "/sessions/child.jsonl", parentTaskContext: { ...parentTaskContext, sourceKind: "transcript" } })).toMatchObject({ source: "/sessions/child.jsonl", resumeSessionId: "canonical-child", parentTaskContext: { sourceKind: "transcript", subagent: { id: "canonical-child" } } });
  });
  test("opens a live child before its transcript is discoverable but never invents a transcript source", () => {
    expect(subagentSessionTarget({ parentSource: "__codex_app__:parent", childId: "child" })).toMatchObject({ source: "__codex_app__:child" });
    expect(subagentSessionTarget({ parentSource: "/sessions/parent.jsonl", childId: "child" })).toBeUndefined();
  });
  test("shows parent task metadata only for the matching child and data source", () => {
    const context = { sourceKind: "app-server" as const, subagent: { id: "child", action: "spawn" as const, status: "running" as const, task: "Review renderer." } };
    expect(visibleSubagentParentContext(context, "child", "app-server")).toBe(context.subagent);
    expect(visibleSubagentParentContext(context, "child", "transcript")).toBeUndefined();
    expect(visibleSubagentParentContext(context, "other-child", "app-server")).toBeUndefined();
    expect(visibleSubagentParentContext({ ...context, subagent: { ...context.subagent, isParent: true } }, "child", "app-server")).toBeUndefined();
  });
  test("opens children of live app-server sessions through app-server while retaining the transcript path", () => {
    expect(
      subagentSessionTarget({
        parentSource: "__codex_app__:parent-thread",
        childId: "child-thread",
        transcriptSource: "/sessions/child-thread.jsonl",
      }),
    ).toEqual({
      source: "__codex_app__:child-thread",
      resumeSessionId: "child-thread",
      transcriptSource: "/sessions/child-thread.jsonl",
      returnSource: "__codex_app__:parent-thread",
    });
  });

  test("keeps children of saved transcripts on the transcript transport", () => {
    expect(
      subagentSessionTarget({
        parentSource: "/sessions/parent.jsonl",
        childId: "child-thread",
        transcriptSource: "/sessions/child-thread.jsonl",
      }),
    ).toEqual({
      source: "/sessions/child-thread.jsonl",
      resumeSessionId: "child-thread",
      returnSource: "/sessions/parent.jsonl",
    });
  });
});

describe("shouldMountTerminalView", () => {
  test("preserves an opened CLI across zen switches but still releases read/dormant views", () => {
    const args = {
      mode: "terminal" as const,
      hasSessionId: true,
      hasCwd: true,
      nearViewport: false,
      spawnReady: true,
      alreadyMounted: true,
    };
    expect(shouldMountTerminalView(args)).toBe(true);
    expect(shouldMountTerminalView({ ...args, alreadyMounted: false })).toBe(false);
    expect(shouldMountTerminalView({ ...args, mode: "read" })).toBe(false);
    expect(shouldMountTerminalView({ ...args, dormant: true })).toBe(false);
    expect(shouldMountTerminalView({ ...args, hasSessionId: false })).toBe(false);
  });

  test("mounts live terminal UI only for complete terminal columns near the viewport", () => {
    expect(
      shouldMountTerminalView({
        mode: "terminal",
        hasSessionId: true,
        hasCwd: true,
        nearViewport: true,
        spawnReady: true,
      }),
    ).toBe(true);
  });

  test("defers offscreen terminal UI without changing terminal mode", () => {
    expect(
      shouldMountTerminalView({
        mode: "terminal",
        hasSessionId: true,
        hasCwd: true,
        nearViewport: false,
        spawnReady: true,
      }),
    ).toBe(false);
  });

  test("does not mount without a resumable session and cwd", () => {
    expect(
      shouldMountTerminalView({
        mode: "terminal",
        hasSessionId: false,
        hasCwd: true,
        nearViewport: true,
        spawnReady: true,
      }),
    ).toBe(false);
    expect(
      shouldMountTerminalView({
        mode: "terminal",
        hasSessionId: true,
        hasCwd: false,
        nearViewport: true,
        spawnReady: true,
      }),
    ).toBe(false);
  });

  test("waits for the initial terminal snapshot before resuming", () => {
    expect(
      shouldMountTerminalView({
        mode: "terminal",
        hasSessionId: true,
        hasCwd: true,
        nearViewport: true,
        spawnReady: false,
      }),
    ).toBe(false);
  });
});

describe("shouldMountNewSessionTerminal", () => {
  test("keeps a fresh CLI's scrollback when hidden after its first mount", () => {
    expect(shouldMountNewSessionTerminal({
      hasCwd: true, nearViewport: false, spawnReady: true, alreadyMounted: true,
    })).toBe(true);
    expect(shouldMountNewSessionTerminal({
      hasCwd: true, nearViewport: false, spawnReady: true, alreadyMounted: false,
    })).toBe(false);
  });

  test("mounts transient terminal UI only near the viewport", () => {
    expect(
      shouldMountNewSessionTerminal({
        hasCwd: true,
        nearViewport: true,
        spawnReady: true,
      }),
    ).toBe(true);
    expect(
      shouldMountNewSessionTerminal({
        hasCwd: true,
        nearViewport: false,
        spawnReady: true,
      }),
    ).toBe(false);
  });

  test("requires a cwd to spawn or attach", () => {
    expect(
      shouldMountNewSessionTerminal({
        hasCwd: false,
        nearViewport: true,
        spawnReady: true,
      }),
    ).toBe(false);
  });

  test("waits for the initial terminal snapshot before spawning", () => {
    expect(
      shouldMountNewSessionTerminal({
        hasCwd: true,
        nearViewport: true,
        spawnReady: false,
      }),
    ).toBe(false);
  });
});

describe("shouldHoldOffscreenAttachedTerminal", () => {
  test("holds an attached PTY when its terminal renderer is deferred", () => {
    expect(
      shouldHoldOffscreenAttachedTerminal({
        attachTermId: "term-1",
        terminalMounted: false,
      }),
    ).toBe(true);
  });

  test("does not hold once the terminal renderer is mounted", () => {
    expect(
      shouldHoldOffscreenAttachedTerminal({
        attachTermId: "term-1",
        terminalMounted: true,
      }),
    ).toBe(false);
  });

  test("does not hold unspawned synthetic columns", () => {
    expect(
      shouldHoldOffscreenAttachedTerminal({
        attachTermId: undefined,
        terminalMounted: false,
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// selectDormantTuiSources — restore policy for idle agent TUIs
// ---------------------------------------------------------------------------

describe("selectDormantTuiSources", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 1_800_000_000_000;
  const wt = "/repo/needle-cloud";
  const policy = { now: NOW, idleMs: 3 * DAY, alwaysLiveCount: 8 };

  const tui = (
    source: string,
    extra: Partial<OpenSession> = {},
  ): OpenSession => ({
    agent: "claude",
    source,
    mode: "terminal",
    resumeSessionId: source,
    ...extra,
  });

  /** N restorable TUIs, `sid-0` newest, each one day older than the last. */
  const ladder = (n: number) => {
    const sessions: OpenSession[] = [];
    const ages = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      sessions.push(tui(`sid-${i}`));
      ages.set(`sid-${i}`, NOW - i * DAY);
    }
    return { byWt: { [wt]: sessions }, ages };
  };

  test("a session idle past the threshold goes dormant", () => {
    const byWt = { [wt]: [tui("stale")] };
    const ages = new Map([["stale", NOW - 17 * DAY]]);
    expect([
      ...selectDormantTuiSources(byWt, ages, { ...policy, alwaysLiveCount: 0 }),
    ]).toEqual(["stale"]);
  });

  test("Friday afternoon → Monday morning stays live (the 2.5d gap)", () => {
    const byWt = { [wt]: [tui("weekend")] };
    const ages = new Map([["weekend", NOW - Math.round(2.5 * DAY)]]);
    expect(
      selectDormantTuiSources(byWt, ages, { ...policy, alwaysLiveCount: 0 })
        .size,
    ).toBe(0);
  });

  test("the N most recent stay live no matter how long since last interaction", () => {
    // Every session is far past the idle threshold — only recency saves them.
    const sessions: OpenSession[] = [];
    const ages = new Map<string, number>();
    for (let i = 0; i < 12; i++) {
      sessions.push(tui(`sid-${i}`));
      ages.set(`sid-${i}`, NOW - (100 + i) * DAY); // 100..111 days idle
    }
    const dormant = selectDormantTuiSources({ [wt]: sessions }, ages, policy);
    // Top 8 by recency exempt; the remaining 4 sleep.
    expect(dormant.size).toBe(4);
    for (let i = 0; i < 8; i++) expect(dormant.has(`sid-${i}`)).toBe(false);
    for (let i = 8; i < 12; i++) expect(dormant.has(`sid-${i}`)).toBe(true);
  });

  test("unknown-age sessions are never put to sleep", () => {
    const byWt = { [wt]: [tui("mystery")] };
    expect(
      selectDormantTuiSources(byWt, new Map(), {
        ...policy,
        alwaysLiveCount: 0,
      }).size,
    ).toBe(0);
  });

  test("unknown-age ranks below known-age for the always-live slots", () => {
    const byWt = { [wt]: [tui("unknown"), tui("recent"), tui("old")] };
    const ages = new Map([
      ["recent", NOW - 1 * DAY],
      ["old", NOW - 40 * DAY],
    ]);
    // One slot: "recent" takes it. "old" sleeps; "unknown" is un-judgeable.
    const dormant = selectDormantTuiSources(byWt, ages, {
      ...policy,
      alwaysLiveCount: 1,
    });
    expect([...dormant]).toEqual(["old"]);
  });

  test("idleMs <= 0 disables dormancy entirely", () => {
    const { byWt, ages } = ladder(50);
    expect(
      selectDormantTuiSources(byWt, ages, { ...policy, idleMs: 0 }).size,
    ).toBe(0);
  });

  test("ranks over the full restorable set, so live PTYs still consume slots", () => {
    // Regression: ranking over only not-yet-spawned candidates would let the
    // exemption drift as the drain progresses and eventually wake everything.
    // sid-0..sid-3 are already live and are the 4 most recent — with
    // alwaysLiveCount=4 they take every slot, so sid-4+ must sleep.
    const sessions: OpenSession[] = [];
    const ages = new Map<string, number>();
    for (let i = 0; i < 8; i++) {
      sessions.push(
        tui(`sid-${i}`, i < 4 ? { attachTermId: `t_live_${i}` } : {}),
      );
      ages.set(`sid-${i}`, NOW - (10 + i) * DAY);
    }
    const dormant = selectDormantTuiSources({ [wt]: sessions }, ages, {
      ...policy,
      alwaysLiveCount: 4,
    });
    expect([...dormant].sort()).toEqual(["sid-4", "sid-5", "sid-6", "sid-7"]);
  });

  test("ignores shells, read-mode columns, and sessions with no resume id", () => {
    const byWt = {
      [wt]: [
        { agent: "shell" as const, source: "sh" },
        { agent: "claude" as const, source: "read-mode" },
        {
          agent: "claude" as const,
          source: "no-resume",
          mode: "terminal" as const,
        },
      ],
    };
    const ages = new Map([
      ["sh", NOW - 90 * DAY],
      ["read-mode", NOW - 90 * DAY],
      ["no-resume", NOW - 90 * DAY],
    ]);
    expect(
      selectDormantTuiSources(byWt, ages, { ...policy, alwaysLiveCount: 0 })
        .size,
    ).toBe(0);
  });

  test("the background spawner skips dormant sources", () => {
    const byWt = { [wt]: [tui("live-one"), tui("sleepy")] };
    const picked = selectSessionsForBackgroundSpawn(byWt, {
      liveTerminalIds: new Set(),
      inFlight: new Set(),
      newTermIds: {},
      dormantSources: new Set(["sleepy"]),
    });
    expect(picked.map((c) => c.source)).toEqual(["live-one"]);
  });

  test("scrolling a dormant column into view does not mount its terminal", () => {
    const args = {
      mode: "terminal" as const,
      hasSessionId: true,
      hasCwd: true,
      nearViewport: true,
      spawnReady: true,
    };
    expect(shouldMountTerminalView(args)).toBe(true);
    expect(shouldMountTerminalView({ ...args, dormant: true })).toBe(false);
  });
});


test("background recovery matches real identities and replaces shell attachment IDs without spawning duplicates", () => {
  const original={"/repo":[
    {agent:"shell",source:"__attached__:shell:old-shell",attachTermId:"old-shell"},
    {agent:"codex",source:"unrelated-new-session"},
    {agent:"codex",source:"kept.jsonl",resumeSessionId:"keep"},
    {agent:"codex",source:"skipped.jsonl",resumeSessionId:"skip"}
  ]} as any;
  const decision=applyBackgroundRestoreDecision(original,[
    {id:"command:r:dev",cwd:"/repo/package",terminalId:"old-shell"},
    {id:"terminal:agent",cwd:"/repo",ownerId:"keep"},
    {id:"terminal:skip",cwd:"/repo",ownerId:"skip"}
  ],[{id:"command:r:dev",ok:true,termId:"new-shell"},{id:"terminal:agent",ok:true,termId:"new-agent"}],{});
  expect(decision.byWt["/repo"]).toEqual([
    {agent:"shell",source:"__attached__:shell:new-shell",attachTermId:"new-shell"},
    original["/repo"][1],
    {...original["/repo"][2],attachTermId:"new-agent",mode:"terminal",surface:"terminal",visualAppStopped:undefined,renderKey:"restore:new-agent"}
  ]);
  expect(resolveTermId(decision.byWt["/repo"]![0]!,decision.newTermIds)).toBe("new-shell");
  expect(decision.sourceChanges).toEqual({"__attached__:shell:old-shell":"__attached__:shell:new-shell"});
});


test("explicitly shared terminals stay mounted across Zen navigation while unshared shells defer", () => {
  const fresh = { hasCwd: true, nearViewport: false, spawnReady: true, outputShared: true };
  expect(shouldMountNewSessionTerminal(fresh)).toBe(true);
  expect(shouldMountNewSessionTerminal({ ...fresh, outputShared: false })).toBe(false);
  expect(shouldMountNewSessionTerminal({ ...fresh, spawnReady: false })).toBe(false);
  const resumed = { ...fresh, mode: "terminal" as const, hasSessionId: true };
  expect(shouldMountTerminalView(resumed)).toBe(true);
  expect(shouldMountTerminalView({ ...resumed, outputShared: false })).toBe(false);
  expect(shouldMountTerminalView({ ...resumed, dormant: true })).toBe(false);
  expect(shouldMountTerminalView({ ...resumed, mode: "read" })).toBe(false);
});

test("canonical recovery wakes exactly the saved running set, not older terminal columns", () => {
  const old = { agent: "codex", source: "old.jsonl", resumeSessionId: "old", mode: "terminal", attachTermId: "stale" };
  const active = { agent: "codex", source: "active.jsonl", resumeSessionId: "active", surface: "read", visualAppStopped: true };
  const result = applyBackgroundRestoreDecision({ "/repo": [old, active, {agent:"codex",source:"__new__:codex:stale-placeholder"}] } as any,
    [{ id: "terminal:active", cwd: "/repo", ownerId: "active" }],
    [{ id: "terminal:active", ok: true, termId: "replacement" }], { "old.jsonl": "stale" });
  const restored = result.byWt["/repo"]!.find(s => s.source === "active.jsonl")!;
  expect(restored.mode).toBe("terminal");
  expect(restored.visualAppStopped).not.toBe(true);
  expect(applySessionSurfacePreference(restored, {"active.jsonl":"read"}).mode).toBe("terminal");
  expect(result.byWt["/repo"]!.find(s => s.source === "old.jsonl")!.mode).toBeUndefined();
  expect(result.newTermIds["old.jsonl"]).toBeUndefined();
  expect(result.byWt["/repo"]!.some(s => s.source === "__new__:codex:stale-placeholder")).toBe(false);
  expect(selectSessionsForBackgroundSpawn(result.byWt, { liveTerminalIds: new Set(["replacement"]), inFlight: new Set(), newTermIds: result.newTermIds })).toEqual([]);
});

test("column drops use identities despite hidden columns and intervening changes", () => {
  const rows = ["hidden", "a", "b", "c"].map(source => ({source}));
  expect(reorderSessionColumns(rows, "a", "c", "right").map(s => s.source)).toEqual(["hidden","b","c","a"]);
  expect(reorderSessionColumns(rows, "c", "a", "left").map(s => s.source)).toEqual(["hidden","c","a","b"]);
  expect(reorderSessionColumns(rows, "b", "c", "left")).toEqual(rows);
  expect(reorderSessionColumns(rows, "missing", "c", "right")).toBe(rows);
  expect(reorderSessionColumns(rows, "a", "missing", "right")).toBe(rows);
});

test("recovery preserves unrelated running columns and their terminal mappings", () => {
  const running = [
    {agent:"codex",source:"__new__:codex:running",mode:"terminal"},
    {agent:"claude",source:"running.jsonl",mode:"terminal",attachTermId:"live-claude"},
  ] as OpenSession[];
  const decision = applyBackgroundRestoreDecision({"/repo":running},
    [{id:"terminal:old",cwd:"/repo",ownerId:"old"}], [],
    {"__new__:codex:running":"live-codex"}, new Set(["live-codex","live-claude"]));
  expect(decision.byWt["/repo"]).toEqual(running);
  expect(decision.newTermIds).toEqual({"__new__:codex:running":"live-codex"});
});

test("restored commands recreate their columns after old process exits removed them", () => {
  const restored = applyBackgroundRestoreDecision({"/repo":[]} as Record<string, OpenSession[]>,
    [{id:"command:repo:dev",kind:"command",cwd:"/repo/package",worktreePath:"/repo",commandId:"dev"}],
    [{id:"command:repo:dev",ok:true,termId:"new-command"}], {});
  expect(restored.byWt["/repo"]).toEqual([{agent:"shell",source:"__attached__:shell:new-command",attachTermId:"new-command"}]);
  expect(openSessionHasLiveTerminal(restored.byWt["/repo"]![0]!,{liveTerminalIds:new Set(["new-command"]),newTermIds:restored.newTermIds})).toBe(true);
});


test("command recovery retains a saved slot after terminal identity mappings are lost", () => {
  const order = ["left.jsonl", "__new__:shell:dev", "right.jsonl"];
  const positions = {
    dev: { wtPath: "/repo", source: order[1], columnOrder: order },
  };
  const original = {
    "/repo": order.map((source) => ({
      agent: source.includes("shell") ? "shell" : "codex",
      source,
    })),
  } as any;
  const result = applyBackgroundRestoreDecision(
    original,
    [
      {
        id: "command:r:dev",
        kind: "command",
        commandId: "dev",
        cwd: "/repo/package",
        worktreePath: "/repo",
        terminalId: "dead",
      },
    ],
    [{ id: "command:r:dev", ok: true, termId: "new-dev" }],
    {},
    new Set(),
    positions,
  );
  expect(result.byWt["/repo"].map((s) => s.source)).toEqual([
    order[0],
    "__attached__:shell:new-dev",
    order[2],
  ]);
});

test("missing command columns recover between their old neighbours independent of restore order", () => {
  const order = ["left.jsonl", "old-a", "old-b", "right.jsonl"];
  const positions = {
    a: { wtPath: "/repo", source: "old-a", columnOrder: order },
    b: { wtPath: "/repo", source: "old-b", columnOrder: order },
  };
  for (const ids of [
    ["a", "b"],
    ["b", "a"],
  ]) {
    const candidates = ids.map((id) => ({
      id: `command:r:${id}`,
      kind: "command" as const,
      commandId: id,
      cwd: "/repo/pkg",
      worktreePath: "/repo",
    }));
    const result = applyBackgroundRestoreDecision(
      {
        "/repo": [
          { agent: "codex", source: order[0] },
          { agent: "codex", source: order[3] },
        ],
      } as any,
      candidates,
      ids.map((id) => ({
        id: `command:r:${id}`,
        ok: true,
        termId: `new-${id}`,
      })),
      {},
      new Set(),
      positions,
    );
    expect(result.byWt["/repo"].map((s) => s.source)).toEqual([
      order[0],
      "__attached__:shell:new-a",
      "__attached__:shell:new-b",
      order[3],
    ]);
  }
});

test("recovery relocates a command already announced by startup without duplicating it", () => {
  const order = ["left", "old-dev", "right"];
  const result = applyBackgroundRestoreDecision(
    {
      "/repo": [
        { agent: "codex", source: "left" },
        { agent: "codex", source: "right" },
        { agent: "shell", source: "__attached__:shell:new-dev" },
      ],
    } as any,
    [
      {
        id: "command:r:dev",
        kind: "command",
        commandId: "dev",
        cwd: "/repo/pkg",
        worktreePath: "/repo",
      },
    ],
    [{ id: "command:r:dev", ok: true, termId: "new-dev" }],
    {},
    new Set(),
    { dev: { wtPath: "/repo", source: "old-dev", columnOrder: order } },
  );
  expect(result.byWt["/repo"].map((s) => s.source)).toEqual([
    "left",
    "__attached__:shell:new-dev",
    "right",
  ]);
});

test("command history tracks user reorders but freezes existing slots while restoration is pending", () => {
  const commands = new Map([["dev", { wtPath: "/repo", source: "dev" }]]);
  const original = rememberCommandPositions(
    {},
    { "/repo": [{ source: "left" }, { source: "dev" }, { source: "right" }] },
    commands,
  );
  expect(original.dev.columnOrder).toEqual(["left", "dev", "right"]);
  const removed = rememberCommandPositions(
    original,
    { "/repo": [{ source: "left" }, { source: "right" }] },
    commands,
  );
  expect(removed).toBe(original);
  const moved = {
    "/repo": [{ source: "dev" }, { source: "left" }, { source: "right" }],
  };
  expect(
    rememberCommandPositions(original, moved, commands).dev.columnOrder,
  ).toEqual(["dev", "left", "right"]);
  expect(rememberCommandPositions(original, moved, commands, true)).toBe(
    original,
  );
});
