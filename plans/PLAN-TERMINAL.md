# PLAN-TERMINAL.md — embedded terminals

**Status: in progress** (branch `feat/embedded-terminal`).

A feature-branch build that lets you interact with `claude` / `codex` /
`$SHELL` directly inside supergit, with a real cross-platform terminal
emulator — full TUI, colours, Ctrl+C, slash commands, permission prompts,
the works.

## The mental model

The session list in the dashboard becomes a list of **conversations**, each
in one of two states:

- **Dormant** — JSONL exists on disk, supergit isn't hosting a live process
  for it. (Most sessions you've ever opened.) Renders as the existing
  markdown-rendered read-only view.
- **Alive** — supergit owns a PTY running `claude --resume <sid>` (or
  similar) in the session's cwd. Renders as an `xterm.js` terminal panel
  attached to that PTY.

"Live" means *supergit is hosting the PTY.* A session you're running in
iTerm right now, outside supergit, is still dormant from our view — we
can't see other people's PTYs. (We could later flag "recently-modified
JSONL" as "active elsewhere" with an orange dot, but that's a nice-to-have.)

### The Resume button

The header of each session column gets a **Resume in terminal** button. Its
behaviour depends on session state:

- **Dormant** → spawn a new PTY via the daemon: `claude --resume <sid>` in
  the session's cwd, registered in the in-memory terminals map. The column
  flips from the read-only renderer to the terminal panel. Session becomes
  **alive**.
- **Alive** → no spawn. The UI just opens a WebSocket to the existing
  PTY's I/O endpoint and replays recent scrollback. Same machinery for
  page reload, second browser tab, or clicking Resume on an already-live
  session.

### Closing a terminal disposes it

There is exactly one close action: `×`. Clicking it sends SIGTERM, waits
500ms, sends SIGKILL if still alive, and removes the entry from the
terminals map. The session flips back to **dormant**. The JSONL on disk
keeps whatever the agent wrote.

We **don't** offer a "detach but keep running" option, deliberately. The
risk of dangling claude/codex processes the user can't see is worse than
the convenience of background-keepalive. If you want to keep a long-running
agent in the background, run it in your own terminal — supergit's job is
not to manage daemons.

The reload behaviour follows from "close = dispose": when a UI's
WebSocket to a terminal closes, the daemon starts a short grace timer
(~3s). If no new WS attaches before the timer fires, the PTY is
disposed. Browser reload reconnects within that window and the session
stays alive; outright closing the panel (or the tab) lets the timer
fire and the PTY dies cleanly. Multiple browser tabs are fine — the
PTY only dies when the *last* subscriber drops and the grace passes.

### Why this design is the right one

- Read mode stays the default — it's the right experience for skimming
  many sessions across many worktrees. Markdown, icons, fast.
- Terminal mode is the *interactive driver* — one click away when you need
  it, invisible otherwise.
- No duplicate views. Each column is in exactly one mode at a time.
- The existing chat-input composer (a fire-and-forget `claude -p`) can
  stay as a "quick reply without firing up a full TUI" affordance, or be
  retired once Resume feels good. Decide after we use it.

This document is a plan, not a spec. Open questions are called out. Adjust
as we build.

---

## Goals

1. Open a new terminal from a worktree row. It spawns a PTY in the worktree's
   path with a configurable command (default: `$SHELL`; quick-launch buttons
   for `claude`, `claude --continue`, `codex`).
2. **Multiple terminals per worktree, side-by-side**, mirroring the existing
   sessions strip (drag-to-reorder, horizontal scroll when over).
3. **Survive page reload.** A terminal's lifetime is bound to the daemon
   process, not to the websocket. Reload the UI → it rebinds to the same
   PTY and sees a scrollback replay of recent output. (Survival across
   *daemon restart* is explicitly out of scope for v0 — see "Daemon
   lifecycle" below for why.)
4. **Two distinct affordances per terminal window:**
   - `×` (close window) — detaches the UI but the PTY keeps running in
     the daemon, so a UI reload picks it up again.
   - `🗑️` (dispose) — sends SIGTERM, waits, sends SIGKILL, removes from
     the store. Explicit "I'm done with this terminal".
5. **No data loss on UI reconnect.** A reconnecting UI sees a scrollback
   replay of recent output (last N KB) so the conversation context is
   visible without scrolling into stdout-from-before-the-reload territory.
6. **Natural-exit paths just work.** Four ways a terminal can end, all
   handled the same way (see "Exit handling" below):
   - User clicks `🗑️` dispose.
   - User presses Ctrl+C inside the terminal (sends `\x03` → SIGINT to the
     foreground process).
   - User types `exit` and hits Enter (the PTY's process tree ends).
   - Process crashes / killed externally (caught by the sweep).
7. **Cross-platform from day one.** macOS, Linux, Windows all work via
   `node-pty` (forkpty on Unix, ConPTY on Windows).

## Non-goals (v0 of this feature)

- Split panes / tmux-style layouts inside one column.
- Terminal sharing between users (this is single-user supergit).
- Recording or replay export.
- Custom themes, font picker, color presets.
- Integrated input completions or AI-assistance overlay.
- Mobile / touch support for terminals.

---

## Daemon lifecycle (the "survival across daemon restart" question)

Earlier drafts of this plan obsessed over making PTYs survive when the
daemon dies, via `setsid`+sockets or a tmux multiplexer. We're explicitly
**not doing that in v0**. Reasoning:

- In production, the daemon starts when supergit launches and runs until
  the user quits or it crashes. Restarts are rare events where losing the
  live terminal is acceptable (the agent's persisted JSONL is fine; the
  user can `claude --resume <sid>` to pick up the conversation).
- In dev, the high-restart-frequency case used to be `bun --hot` reloading
  the daemon on every save. **We're removing `--hot` from the daemon**
  (see `dev.ts`). The daemon process becomes stable across UI iteration;
  Svelte HMR still works for UI changes. Daemon code changes much less
  often than UI code, and when they happen we restart deliberately.
- An in-app **"Reload daemon"** button gives the user explicit control
  over when running terminals get terminated. No more "I just saved a CSS
  file and my overnight agent died."

This means we can use a single backend everywhere — plain `node-pty`.
The `PtyBackend` interface still exists so a future `TmuxBackend` (for
"please, real survival") can drop in without touching anything above:

```ts
interface PtyBackend {
  spawn(opts: { cwd: string; cmd: string[]; size: { rows: number; cols: number } }): Promise<TerminalHandle>;
  list(): Promise<TerminalRecord[]>;
  kill(id: string, signal?: "SIGTERM" | "SIGKILL"): Promise<void>;
}
```

Notably absent compared to earlier drafts: `attach(id)` for resurrecting
across daemon-process boundaries. The in-memory `manager` map is enough
because the manager and the PTYs share a process lifetime.

### Why node-pty

`node-pty` wraps the OS pseudo-terminal primitives — `forkpty(3)` on
Unix, `ConPTY` on Windows (Win10 1809+). Same library VS Code,
Hyper, etc. use. Cross-platform from day one, no shell-out to tmux, no
external dep. The one watch-out is that node-pty has a native compile
step; if it doesn't build cleanly under Bun we fall back to a tiny Rust
or Go PTY broker subprocess. We'll find out in Phase 1.

### "Reload daemon" button

A header-bar affordance in the UI. Clicking it:

1. POSTs `/api/admin/restart`.
2. Daemon broadcasts an `exit` frame on every active terminal WS with
   `{ reason: "daemon-restart" }`.
3. Daemon sends SIGTERM to every managed PTY, waits ~500ms, sends SIGKILL,
   then `process.exit(0)`.
4. `dev.ts` (or the production launcher) respawns the daemon.
5. UI auto-reconnects to the new daemon, sees an empty terminals list,
   shows the prior terminals as "ghost rows" with **Reopen** buttons
   (re-spawn fresh with the same `cmd[]`).

This is a deliberate, user-initiated action — not a thing that happens
silently on save.

---

## Architecture

### Daemon side

```
packages/daemon/src/terminals/
  ├── types.ts              # TerminalRecord, PtyBackend interface
  ├── node-pty-backend.ts   # node-pty implementation (the v0 backend)
  ├── manager.ts            # singleton: lifecycle, replay buffer, process metrics
  ├── ws.ts                 # WebSocket handler
  └── procs.ts              # listProcesses() — pids + cpu/mem for the procs popover
```

#### In-memory state

The manager keeps a `Map<id, ManagedTerminal>` for everything spawned in
the current daemon process. There's no `terminals.json` and no on-disk
PID tracking, because terminals don't outlive the daemon — survival is
explicitly out of scope (see "Daemon lifecycle" above).

`ManagedTerminal` carries:
- `id`, `pid`, `cmd[]`, `agent`, `cwd`, `size`
- `createdAt`
- ring-buffer of recent output (~256KB cap)
- the `node-pty` instance handle
- list of attached WebSockets (broadcast target for live output)

#### Replay buffer

Per terminal: a ring buffer of the last ~256KB of output (configurable),
held in memory. When a WS client connects to an existing terminal, the
buffer is sent first as a single `replay` frame, then live output streams
incrementally. This is what makes "reload the page and pick up where you
were" feel instant — the user sees the agent's recent output without
having to scroll-into-the-void.

#### HTTP routes

```
POST /api/terminals
  body: { worktreeId, cmd[], cols, rows }
  → { id, pid }

GET  /api/terminals?worktreeId=...
  → list of TerminalRecords (alive + recently-exited held for ~5min)

POST /api/terminals/:id/resize
  body: { cols, rows }
  → 204

DELETE /api/terminals/:id
  query: ?force=true to skip SIGTERM and go straight to SIGKILL
  → 204

GET  /api/processes
  → [{ id, pid, cmd[], agent, cwd, createdAt, cpuPercent, memBytes }]
  list of *all* PTYs the daemon currently owns, across all worktrees,
  with live cpu/mem samples. Feeds the procs popover (see UI side).

POST /api/admin/restart
  → 202 (daemon SIGKILLs its terminals, exits; dev.ts or launcher
  respawns it)
```

#### WebSocket

```
ws://localhost:7777/api/terminals/:id/io
```

Binary frames in both directions. From client: keystrokes (raw bytes).
From server: the initial `replay` frame, then output bytes as they arrive.
Resize is HTTP, not WS, so it's idempotent and easy to test.

Heartbeat: ping/pong every 30s; on missed pong the server closes the WS
but **does not kill the PTY**.

### UI side

```
packages/ui/src/terminals/
  ├── TerminalView.svelte      # one xterm.js instance + WS lifecycle
  ├── TerminalStrip.svelte     # horizontal strip mirroring the sessions strip
  ├── ProcessesPopover.svelte  # global popover showing every PTY the daemon owns
  ├── terminalsStore.ts        # open-terminal IDs per worktree, persisted via KVStore
  └── api.ts                   # thin wrapper around the daemon HTTP/WS
```

`TerminalStrip` reuses the same drag-to-reorder pattern and CSS sizing as
`sessions-strip` so the visual rhythm is consistent.

Each `TerminalView` header has:
- title (the command + agent badge if recognised)
- `×` close button (closes WS + removes from the local open list; PTY
  stays alive in the daemon)
- `🗑️` dispose button (confirm dialog → `DELETE /api/terminals/:id` →
  PTY killed and record deleted)

xterm.js gets its own dep entry. We DO NOT bundle a server-side terminal
emulator; the daemon just shovels bytes. Color, prompt, alt-screen are
all xterm.js's job.

### Processes popover (next to "Actions")

A global "Processes" button in the header (next to the existing Actions
button) opens a popover listing **every PTY the daemon currently owns**,
across all worktrees. Useful when:
- You closed a terminal window but left the PTY running and want to find
  it again.
- A runaway process is using CPU and you want to kill it directly.
- You're about to "Reload daemon" and want to see what's going to die.

Each row shows:
- agent icon (claude / codex / shell) + command (`claude --continue`,
  `/bin/zsh`, …)
- worktree the PTY belongs to (clickable — jumps to that worktree)
- uptime (relative, e.g. "12m active")
- live cpu % + memory (sampled every 2s while popover is open)
- `×` button → `DELETE /api/terminals/:id` (with confirm)

Implementation notes:
- Popover polls `GET /api/processes` every 2s while open; closes the
  poll loop on close to keep idle cost zero.
- `/api/processes` collects cpu/mem by reading `/proc/<pid>/stat` on
  Linux, calling `ps -o pid,pcpu,rss,etime -p <pid>` on macOS (cheap
  enough for our handful of PTYs), and via `wmic`/`Get-Process` on
  Windows. Wrapped in a small `procs.ts` helper so platforms are
  swappable. We do not pull in `pidusage` or `systeminformation` as
  dependencies for v0 — shelling out is fine for ≤20 PTYs.
- The popover lives at the dashboard scope, not per-worktree, on
  purpose: it's the "global view of everything supergit is running."

### Exit handling

A terminal can end via four paths:

1. **User clicks `🗑️` dispose.** Daemon sends SIGTERM (5s grace), then
   SIGKILL, marks record `exited`, broadcasts an `exit` frame on the WS.
2. **User presses Ctrl+C (or any other interrupt sequence).** xterm.js
   sends raw bytes (`\x03`) over the WS; the PTY translates them to
   SIGINT for the foreground process. The PTY itself stays alive unless
   what it was running decides to terminate. (For `claude` this cancels
   the current request; for `$SHELL` it interrupts the current command.
   Same behavior as a real terminal.)
3. **User types `exit` (or the agent quits).** The PTY's process tree
   terminates naturally, the kernel closes the master fd, our backend's
   read loop returns EOF, manager records `exited`, broadcasts `exit`
   on the WS.
4. **Process crashed / killed externally.** A periodic `kill -0 pid`
   sweep (every 5s) detects the death even if we missed the EOF, and
   reconciles `terminals.json`.

In all cases the UI receives an `exit` frame with `{ code, signal }` and
flips the view into an "exited" state: the buffer remains visible
(scrollable, copyable), the input is disabled, and the header offers
**Reopen** (spawn fresh with same `cmd[]`) or **Remove** (delete the
record).

### Reconnect protocol (UI reload only — not daemon restart)

UI boot sequence for a worktree row:

1. Read `terminalsStore[wtId]` from localStorage — list of terminal IDs
   we *expect* to be there, plus the `cmd[]` we used to spawn each.
2. `GET /api/terminals?worktreeId=<wtId>` — what's actually alive.
3. **Intersection** is rendered as open. **Expected-but-gone** is shown
   as a "ghost" row with a **Reopen** button that respawns the same
   `cmd[]` (this is what the user sees after a daemon restart).
4. **Alive-but-not-expected** is also rendered (e.g. another browser
   tab opened it, or this UI just had a hard reload).

For each rendered terminal: open WS, receive `replay`, then live.

---

## Phasing

### Phase 0 — feature branch + scaffolding (half day)

- Branch `feat/terminal` off main.
- Empty `packages/daemon/src/terminals/` + types + a `PtyBackend`
  interface stub.
- Drop `--hot` from the daemon in `dev.ts` (done — committed alongside
  this plan so the dev-loop assumption is in place before any terminal
  code lands).
- No UI yet.

### Phase 1 — node-pty backend, daemon only (1–2 days)

- Add `node-pty` as a daemon dep.
- Implement spawn + kill + write + onData against a real PTY.
- Build the in-memory `ManagedTerminal` map + replay ring buffer.
- Periodic `kill -0 pid` sweep to detect external death.
- If node-pty doesn't compile cleanly under Bun, fall back plan: 200-line
  Rust/Go PTY broker we spawn as a subprocess. Daemon stays Bun-only.

### Phase 2 — HTTP + WS endpoints (half day)

- POST/GET/DELETE/resize routes + integration tests that exercise the
  same payload contracts the UI will use (matches the daemon test
  style from CLAUDE.md).
- WS handler with replay-frame-first protocol.
- `POST /api/admin/restart` (SIGKILL all, `process.exit(0)`).
- `GET /api/processes` + `procs.ts` (per-platform cpu/mem sampler).

### Phase 3 — UI integration (1–2 days)

- xterm.js dep, `TerminalView` wired to WS.
- `TerminalStrip` slotted into the worktree row, alongside the sessions
  strip but visually distinct (different chip color, "TTY" badge).
- Close-vs-dispose buttons with confirm.
- Storage for expected-terminals + reconnect-on-reload (UI reload, not
  daemon restart).
- Header **Reload daemon** button → confirm → POST `/api/admin/restart`.
- **Processes popover** next to Actions; 2s polling while open; per-row
  cpu/mem; per-row `×` for kill.

### Phase 4 — polish (open-ended)

- Quick-launch buttons (`claude`, `claude --continue`, `codex`,
  `$SHELL`).
- Indicator when a background terminal has new output the user hasn't
  looked at (a dot on the closed terminal's reopen affordance).
- Slim custom scrollbar styling carried into xterm.js as well.

---

## TDD plan

Following CLAUDE.md, every block ships with tests first:

- `nodePtyBackend.test.ts` —
  - spawns `bash -c "echo hello; sleep 0.1"`, asserts replay buffer
    contains "hello".
  - spawns an interactive `cat`, writes bytes in, reads them back from
    the WS broadcast.
  - kill(SIGTERM) gracefully exits a `bash -c "trap exit TERM; sleep
    300"`.
  - external-death detection: `bash -c "exit 7"`, sweep should mark the
    record as `exited` with `{ code: 7 }`.
- `replayBuffer.test.ts` — ring eviction at the cap, replay returns the
  tail, no truncation mid-escape-sequence (this matters for ansi colors).
- `terminalRoutes.test.ts` — POST then GET shows the record, DELETE then
  GET shows it gone. WS replay frame arrives before any live frame.
- `procs.test.ts` — `listProcesses()` against a real `sleep 60` child
  returns sensible pcpu/rss; gracefully returns zeros if the platform
  helper is missing.
- `terminalsStore.test.ts` (UI side) — KVStore-injected, persists across
  reload, ghost-row behavior for missing terminals.

Tests run as part of `bun test`. We do NOT mock the PTY in the backend
tests — we exec a real `bash -c '...'`, just like the rest of the daemon
suite uses real git.

---

## Reload survives the live agent session (implemented)

A brand-new agent TUI (`__new__:claude:<id>` / `__new__:codex:<id>`)
that's been alive long enough for its JSONL header to land on disk
survives a hard page reload as a `--resume <real-sid>` spawn rather
than a fresh PTY. Mechanism:

- The activity-SSE handler in `App.svelte` stamps the real agent-side
  session id onto the matching `__new__:` `OpenSession` via
  `stampDiscoveredSessionId` (see `storage.ts`). Match key: `(cwd, agent)`.
- `PersistedSession` carries an optional `resumeSessionId` through
  `OpenSessionsStore`, so the stamp survives a reload.
- The transient-column render branch builds the cmd via
  `cmdForOpenSession(s, defaultShell)`: bare `claude` / `codex` when no
  sid has been discovered yet, `claude --resume <sid>
  --allow-dangerously-skip-permissions` / `codex resume <sid>` once it has.

Spec lives in `packages/ui/test/storage.test.ts` (`cmdForOpenSession`,
`stampDiscoveredSessionId`, `OpenSessionsStore + resumeSessionId
round-trip`, and the end-to-end `reload-resume round-trip` suite).

Still-open follow-up:
- **Reattach before resume.** If the daemon's PTY-grace window hasn't
  fired, prefer reattaching to the live PTY (the `attachTermId` path
  used by shells) over a fresh `--resume`. Needs an `ownerId`-keyed
  lookup the agent-column render branch can hit on remount. `GRACE_MS`
  was already widened to 30s (see `server.ts`) so a hard reload almost
  always lands inside the grace window — making this fix even more
  impactful than the resume path it falls back to.

## Terminal program status (OSC 7501)

The PTY broker observes OSC 7501 on the live output stream and answers the
capability probe before forwarding terminal output. Raw output and scrollback
retain their byte order. Replay carries the current status snapshot and does
not process old probes or reports a second time. Status replies do not count
as user input.

Each terminal keeps bounded hierarchical records with replacement, inherited
app identifiers, subtree clear, and prompt, reset, and exit lifetimes. The
session header and dock consume the same status from either the renderer or
its hold socket. Explicit reports take precedence over inferred activity;
terminals with no current report use the broker's existing activity and
prompt detection. When a report is cleared, only output after the clear can
restart that detection, including when a single PTY read spans the clear.
The offscreen terminal browser test exercises status updates on the hold
socket and their handoff to a newly mounted renderer.

## Codex CLI working state (2026-09-10)

Codex idle animations continuously emit PTY bytes, so byte-silence timers
cannot identify an active agent turn. The existing activity tail now tracks
`event_msg` lifecycle records: `task_started` raises working;
`task_complete` and `turn_aborted` lower it. It restores the latest state
when discovering a file, retains partial JSONL records across writes, and
sends full state snapshots over the existing SSE connection on changes and
reconnect. No additional dependency is needed.

Both visible and deferred terminal columns use that state for Codex. The
dock's separate recent-I/O spinner is disabled for Codex; rendering and byte
counters still receive every repaint. Unknown sessions remain idle until
linked to their JSONL. Fresh-file discovery also feeds the existing session
linker when the first turn preceded watcher attachment. Discovery retains
the existing 30-second cadence and 64-recent-session limit. Explicit terminal
exit clears the indicator, including through an offscreen hold socket.

Regression coverage lives in `activity.test.ts`, `codex-event-stream.test.ts`,
and `terminal-hold.test.ts` (lifecycle, discovery, partial lines, reconnect
snapshots, daemon isolation, output independence, and held-terminal exit).

## Codex CLI scrollback across zen switches (2026-09-10)

Once opened, Codex terminal views now stay mounted while hidden. Destroying
xterm on each zen switch discarded its 5,000-line scrollback; reattachment
could only replay the daemon's last 256 KB of raw PTY output, which idle
animation can quickly replace. Retaining xterm preserves the parsed history
and viewport. TerminalView's existing hidden-output buffering and WebGL
release still apply. Never-opened offscreen terminals remain deferred, and
read/dormant/closed sessions still release their renderer. This retains one
xterm buffer per visited Codex CLI; it does not expand daemon replay storage
or add a dependency. Regression tests cover both fresh and resumed columns.

## Open questions

1. **node-pty under Bun:** does the prebuilt binary load cleanly on macOS
   ARM with Bun's Node-API shim? If not, we pin a Bun version, write
   a small PTY broker subprocess, or postpone Windows and use a
   pure-Bun forkpty wrapper on Unix.
2. **macOS launchd / GUI-launch PATH:** if the user launches supergit
   via double-click rather than a shell, the spawned PTY may inherit a
   minimal `PATH`. Probably needs an explicit env merge from the user's
   `~/.zshrc` — punt to a follow-up phase.
3. **Output indicator:** if a closed terminal produces output, do we show
   a count? A dot? A glow? UX call we'll make once it's wired up.
4. **Resize semantics:** if two browser tabs are connected to the same
   terminal at different sizes, who wins? Cheap answer: last-write-wins.
   Better answer: track per-WS size and use the min. Decide after we
   have something to look at.

## Risks & mitigations

- **Native module pain.** If node-pty doesn't build cleanly under Bun,
  fall back to a small PTY broker subprocess (Rust or Go). Daemon stays
  Bun-only either way.
- **Daemon restart kills active work.** Real cost; mitigated by (a) not
  running `--hot`, so daemon restarts only happen on deliberate Reload,
  and (b) Claude/Codex sessions are recoverable via `--resume` from the
  agent's own JSONL on disk.
- **Storage bloat from replay buffers.** Buffers are in-memory only and
  capped per terminal; nothing on disk.
- **Security:** terminals run arbitrary user commands; we accept this
  (it's a local dashboard, not multi-tenant). CORS stays locked to
  `localhost:7779`. The WS endpoint validates terminal IDs against the
  in-memory manager before bridging bytes.


### Read-only agent observation (2026-11-03)

Terminal views can publish bounded rendered xterm text through an explicit
"Share output with agents" toggle. MCP list_shared_terminals/read_terminal_output
expose only these snapshots, including SSH output without another SSH login.
Sharing applies to connected agents, not a single agent identity. Snapshots stay
in memory, cap at 32,000 characters, and expire after 15 seconds without a UI
refresh. Stop sharing revokes immediately. This grants no PTY input, resizing,
signals, execution, or close capability. Existing command/session controls retain
their separate authorization requirements. Output is untrusted data. Observation
requires a mounted terminal view; it does not create a PTY subscriber or change
terminal lifetime. Full-screen terminal programs expose their rendered buffer,
not a command history. No production restart or build performed.

While sharing, Copy agent prompt copies instructions containing the exact terminal
ID and read_terminal_output tool name for pasting into a Treetop-connected agent.
Copying does not submit a message or grant additional access.

The sharing toggle and Copy agent prompt now live in the header menu for both
fresh and resumed terminal columns. Menu clipboard writes prefer the modern
browser API and show confirmation only after success; failures remain visible
for retry. Installed logs showed snapshot requests but no clipboard error.
All four changed Svelte components compile; 16 clipboard behavior tests pass.


Quiet-period observation: this is available to every live internal terminal, not
just SSH (local shells, internal project commands and agent TUIs all use the same
TerminalView menu). Each terminal still requires explicit Share output with agents;
external OS terminal windows and unrendered background command logs are not
captured. No automatic sharing is enabled.

Raw output on the existing PTY-to-UI path marks a shared terminal active without
retaining extra bytes. Notifications are coalesced until at least 1.5 seconds of
output silence, then emitted on a 250ms daemon sweep only after a fresh UI screen
snapshot has arrived. The existing 2-second UI snapshot cadence can delay delivery
beyond 1.5 seconds. A quiet period is not proof of command completion. Initial
sharing/list changes and revocation remain immediate; revocation/expiry clears
pending output events. Unchanged heartbeat snapshots do not produce notifications.
The copied prompt explains resource watching and the quiet-period semantics.


Header sharing visibility: fresh and resumed terminal headers show a small green
eye beside the menu while sharing is live and snapshot publishing has no error.
The enable action is now Share output and copy agent prompt: it starts publishing
and copies the exact terminal ID/instructions directly from the same click, keeping
clipboard access in the trusted gesture. Copy agent prompt remains available while
sharing; Stop sharing revokes without copying. The menu's existing clipboard
success/failure feedback applies to the combined enable/copy action.
Validation: all four changed Svelte components compile; clipboard behavior tests
pass. Source-only update, no rebuild/reinstall.


Zen navigation regression: shell/Claude terminal renderers were unmounted when
offscreen, losing their component-local sharing choice and ceasing snapshot
refreshes (daemon access expired after 15 seconds). Explicit sharing now keeps
that existing renderer mounted across visibility changes for the same source.
The mount hold uses sharing intent, independently of the header's current-health
indicator, so a transient publish error cannot unmount and lose the choice.
Shared hidden terminals continue parsing output; hidden backlog is flushed in byte
order before new bytes and snapshots. Unshared terminals retain existing deferral.
Closing/stopping/changing the source still follows its existing lifecycle.
Regression test verifies fresh/resumed shared terminals survive offscreen gating,
while unshared, read, dormant and unready views still release/defer. All 133 routing
tests pass and the four affected components compile. Not rebuilt/installed.


Sharing lifetime correction (supersedes the 15-second expiry above): explicit
permission now lasts until Stop sharing or terminal closure, with no idle timeout.
Snapshot freshness is independent: reads return snapshot_age_ms and snapshot_stale
(after 15 seconds without a refresh) instead of revoking access. The daemon prunes
grants for closed terminals. Recreated terminal views query their existing sharing
state from the daemon; heartbeat refreshes cannot create a grant and therefore
cannot undo another view's Stop sharing. Grants remain scoped to the running daemon.
The green header eye uses the shared Tooltip component and explains read-only
access and stopping. Share/Stop sharing menu entries have share icons.
Validation: 27 relevant backend tests pass; four affected Svelte components compile.
Changes are not rebuilt/installed yet.

Live subscription test: a read-only background client subscribed to terminal
 t_mw0r7cal_70_89533712 on the installed daemon at :27788. Resource update events
at 2026-11-03T14:15:35Z and 14:16:04Z delivered snapshots showing the user's
helloooooo test and the subsequent Ah, got it :) response. MCP notification
transport works; the shell listener's output is only shown to this agent when
polled. It does not automatically interrupt or wake an agent turn.


The copied reference now also names watch_terminal_output on one short line,
qualified as native Codex observer only. The live test after broker replacement
returned the native-session eligibility error promptly; this observing CLI/external
session cannot receive automatic native tool-output events. No watch was claimed
active. Prompt text compiles; not rebuilt/installed as part of this copy change.


### 2026-11-04: planned broker restart restores the exact live set

2026-11-09 immediate Codex CLI identity: PID/log recovery remains a best-effort fallback; some live TUIs never write structured thread IDs at all. New synthetic-owner Codex terminals using the shared local daemon now connect through a private loopback WebSocket transport owned by the persistent broker. It forwards the CLI's protocol unchanged and binds the exact ID from replies to that connection's thread/start, thread/resume or thread/fork request. It never starts an extra conversation, relies on no model prompt, and ignores unrelated thread broadcasts. Original argv is retained for recovery. The transport survives UI/daemon replacement with the broker and closes with its own terminal. Stop recognizes this transport and still interrupts the loaded turn before closing the PTY. Explicit remote/no-daemon configurations remain untouched. This is broker code: activating it requires a later authorized broker replacement; no running broker or session was restarted while implementing it. Adapter/transport tests and the isolated broker daemon-reconnection regression pass.

2026-11-10 command dropdown editing: keep the dropdown open and the edited command in its original grid cell. Mount only its editor form on a separate fixed layer under document.body, above the scrolling grid, while positioning from the original chip and clamping both axes to viewport margins. Track editor origin separately from menu visibility so idle chips never jump into the inline row. Overlay clicks remain inside the editing interaction; resize/scroll observers reposition the form and clean up on close. Inline editors keep their existing anchoring. Browser coverage verifies the grid stays open, its chip remains in place, editor fields/footer are clickable and the layer fits a narrow viewport.

2026-11-10 command dropdown drag lifetime: pin the popup while any chip drag is active, including copy-to-note drags that do not reorder commands. Cancel pending hover-dismiss timers on drag start and restore hover dismissal on drag end/drop. A window drag-end listener resets state even when the source is dropped elsewhere. Browser coverage keeps a real drag active past the hover-close delay, verifies the command payload reaches an external drop target, and checks normal dismissal resumes afterward.

2026-11-10 clearing command cwd: edit saves now send an explicit empty cwd string when the override is cleared. Omitting the field means preserve the previous value in the partial-update API, which caused old paths to reappear. Existing workspace normalization already removes empty overrides. Browser coverage checks the save payload and reopening the editor; workspace coverage checks omitted-versus-empty semantics and disk persistence.

2026-11-09 command editor text selection: disable the enclosing chip's draggable attribute explicitly while its editor is open, and ignore form-originated drag events. Explicit template dependencies are required here: putting editingLinkId only inside canDragLink did not update the legacy Svelte attribute. Browser coverage drags across the command input to verify actual text selection and checks dragging returns after the editor closes.

2026-11-09 saved command duplication: the command edit form offers Duplicate directly before Cancel, after the right-align spacer. It is absent on new/unsaved commands and disabled for blank command text or an in-flight save. Duplication uses the existing add-command endpoint with current command, cwd and run-mode fields and a copied label, leaving the saved original unchanged. Browser coverage verifies the payload, placement, blank validation and absence in the add form.

2026-11-08 unresolved Codex header metadata: new Codex CLI columns have no preassigned conversation ID, so promotion previously skipped them forever. The cached agent scan now reads Codex's logs_2.sqlite read-only and recovers ownership only from an exact pid:<terminal PID>:<process UUID> record within the terminal lifetime, tied to a known Codex session in the same cwd. Multiple candidate threads/process instances are rejected; no newest-cwd guessing or transcript log-body parsing. The daemon binds only metadata on the existing broker handle, and the UI adopts the resolved ID on the exact transient attachment even when already mounted. Existing promotion then supplies context/activity data. Missing/unsupported logs never block the normal agent scan. A read-only dry run recovered all four affected live terminals and confirmed context token metadata exists. Regression tests cover PID boundaries, old process lifetimes, cwd mismatches, ambiguity, existing ownership and idempotent UI reconciliation. This requires updated daemon/UI code, without replacing the broker or respawning terminals.

2026-11-07 project command overflow: when measured commands exceed their available row width, idle commands move into a Commands menu immediately after the command chips, before app buttons. The popup centers under its trigger, clamps to viewport margins and uses compact content-sized columns instead of stretching across a fixed width. Running, pending and currently edited commands stay inline. Commands observed exiting remain inline for five minutes with their stopped appearance before returning to the idle dropdown; restarting cancels the prior expiry. Retention timers are scoped to the mounted command row and cleaned up on unmount. The menu shows only idle commands, avoiding duplicates of running or opening chips already inline. It renders the same customLinkChip snippet, preserving icons, URL controls and hover edit pencils, in three columns on desktop, two below 760px and one below 460px. The trigger uses the same inline-flex and line-height as the chips to keep row tops aligned. Menu and inline edit anchors remain distinct so only one edit form is shown. It opens on hover/click/focus, supports arrow keys and Escape, and portals to the body to escape row clipping. Widening the row restores all inline chips. If running commands alone exceed the available width, their strip retains its existing independent scrolling. Browser coverage exercises overflow, launching from the menu, keyboard dismissal, resize recovery and existing URL hover behavior.

2026-11-06 column drag ordering: rendered session columns are filtered, so their indices cannot address the saved open-session array. Drag source, preview and drop now use session source identities; insertion resolves against the current saved array and uses the pointer's actual drop side. Regression coverage checks moves in both directions with hidden entries and missing endpoints. No broker change required.

2026-11-06 recovery reconciliation: preserve unrelated columns and synthetic-source mappings when their terminal IDs are confirmed live. The recovery manifest describes stopped processes; it must not demote or remove sessions already running outside that manifest. Regression coverage includes fresh Codex and attached Claude columns alongside the existing stale-column cleanup tests. No broker restart required.

2026-11-06 recovery labels: the daemon's background status/reconnect responses
now add display-only titles from the existing cached AI title index when no
explicit title exists. Exact session IDs or saved terminal/source links resolve
titles; cwd and short ID prefixes never select another session's title. Explicit
names and command names retain precedence, with existing agent/ID labels as the
last fallback. The dialog retains these labels through progress updates without
renaming saved sessions or generating summaries. Unit and headless browser checks
cover title precedence, selection and progress behavior. This needs a UI/daemon
update, not a broker restart; no build or production restart was performed.

The former full-restart procedure used the destructive shutdown RPC: it cleared the broker snapshot while exit notifications persisted UI sessions as stopped. Recovery also left unmatched historical terminal columns eligible for a background launch, which can resemble random old sessions returning on macOS or Windows.

Added POST /api/background/restart and a restart RPC. The broker fences new launches, settles accepted operations, atomically saves its exact live manifest with planned-restart intent, and only then stops resources. The daemon detaches its old controller, waits for the old PID to exit, and launches the installed broker. The UI gates spawning during replacement and automatically replays only a planned restart selection; crash recovery still requires selection. Even an empty live manifest is reconciled before ungating startup. Restored sessions receive new terminal IDs and a remount key; stale exited/dormant flags are cleared. Historical unmatched terminals become read-only, and stale unstarted placeholders are discarded.

Stop all and quit/shutdown intentionally remain destructive stop operations. Agent instructions now distinguish them from restart. Older brokers reject the new restart RPC before stopping anything; this source change needs deployment to the broker. No production restart was performed while implementing the fix.

An app or CLI update can leave the broker's existing Codex app-server running. Visual conversations use that process's model catalog. Terminal launches use the installed CLI catalog. The visual picker reports models waiting for a background restart, and a turn with a stale selection is rejected before submission. A planned broker restart applies the CLI update without changing the saved thread IDs.

`npm run build:launch` rebuilds the broker and helper binaries and preserves the live background process tree. Use `npm run build:launch -- --restart-background` when you intend to interrupt live work and restore recoverable sessions. The detached launcher waits for the rebuilt daemon and then requests a planned broker restart through it, so the daemon starts the newly built broker.

On macOS, the window host can outlive its Launch Services registration and continue holding the single-instance endpoint. The relauncher asks the exact owner to quit, verifies its executable before any force quit, and waits for WebView readiness before recording a successful launch.

Validation: planned restart/restore idempotency and empty-manifest broker regressions, canonical UI selection regressions, and headless browser tests for opt-in crash recovery versus once-only planned recovery. Native macOS runtime validation remains outstanding; the selection path is shared.

Validation result: 136 routing/restore unit tests passed; two targeted broker restart tests passed (14 assertions), and the headless recovery-dialog test passed. The full broker suite passed 17/18; its existing concurrent-owner cleanup assertion also fails against an isolated copy of HEAD, confirming it is independent of this change. Modified Svelte components compile and daemon files parse. Recovery also overrides stale read-surface preferences for manifest-selected CLI sessions so migration cannot silently drop their terminal mode.

### 2026-11-04: CLI observers and explicit sharing labels

The earlier watcher implementation only addressed Treetop's native Codex
app-server. Owning a Codex PTY did not make its conversation a native thread.
Codex CLI launches now use the user's local Codex daemon (`--remote unix://`),
starting that daemon only when its control socket is absent. Explicit remote
endpoints and `--no-daemon` are preserved. Native app-server/headless commands
are not redirected. Existing embedded CLI conversations need reopening through
the updated launcher; they are never resumed into a parallel runtime by watching.

CLI event delivery connects to the daemon's WebSocket control socket using a
private one-use loopback bridge, checks `thread/loaded/list`, then sends the same
`turn/start` external `toolOutput` used by native Codex. No PTY writes, user text,
or turn steering are used. Closing the observer terminal stops delivery; closing
the connector closes only its connection, not Codex's shared daemon.

Interactive Claude Code launches use a session-local stdio MCP bridge and its
documented `claude/channel` capability and `notifications/claude/channel` events.
The bridge forwards existing Treetop tools, scopes watches to its HTTP MCP session,
deduplicates bounded snapshots, marks output as untrusted, and removes watches on
revocation/disconnection. Channel consent and organization policy still apply;
Claude displays its development-channel consent prompt. Headless `-p` retains
HTTP tools because Claude does not activate development channels in print mode.
Other TUIs retain read-only tools/resources; no universal model-wakeup mechanism
is claimed. Reference: https://code.claude.com/docs/en/channels-reference.

Menu text now says Share/Stop sharing terminal output with agents and Copy terminal
reference for an agent. The short copied reference names read_terminal_output and
watch_terminal_output for Codex or Claude.

Validation includes real WebSocket transport exchanges, external-output RPC shape,
loaded-thread refusal without resuming, stdio-to-HTTP channel integration, scoped
watches, deduplication/revocation, and preservation of existing Claude channels.
A live read-only probe reached the installed Codex daemon; a blank real Codex TUI
opened with the new remote launch flags. No model event has yet been delivered to
the existing embedded observer, and no Claude executable was available for a live
Claude session test. Deployment and reopening the observer are still required.

Deployment completed with installer build 2026-11-04T06:51:53.381Z. The packaged
stdio entry passed a clean JSON-only initialize handshake declaring claude/channel.
The installer confirmed WebView readiness and preserved broker PID 126312 and its
generation. All 11 live terminal IDs/PIDs were retained; the other two pre-update
records had already exited at 06:00 and 06:04, before the 06:56 installation.
Per the user's explicit instruction, no broker or session restart was issued.
Direct MCP reads of the newly shared terminal succeeded; watching the existing
embedded observer correctly reports that it needs reopening with the new launcher.
Live model delivery remains unverified until the user chooses to reopen an observer.

Live CLI delivery subsequently confirmed at 07:08 UTC: watch_terminal_output
accepted this observer after reopening, and terminal.output.settled notifications
arrived as treetop.resource_notification external tool output without polling or
user-message injection. The observer received the `test 123` exchange and later
solved the other terminal's word-removal riddle from its pushed snapshot. Cosmetic
terminal repaint/whitespace changes can still produce redundant notifications;
deduplicating those is follow-up work. Claude remains protocol/integration-tested,
with no live Claude client validation on this machine.

2026-11-05 endpoint mismatch: a shared SSH terminal was visible/readable on the
installed daemon at :27787 while another agent manually called the dev MCP server
at :7777 and received "not shared". The agent transcript confirmed the wrong URL;
the green sharing indicator was accurate. Copied terminal references now include
their exact owning UI/proxy MCP endpoint. An /api/mcp alias uses the same MCP
handler as /mcp so Vite's API proxy and remote-daemon API routes also work without
guessing backend ports. Routing/reference tests cover native, dev and remote URLs.
This is a source-only fix; no daemon, broker or active terminal was restarted.


Resume deployment follow-up: recovery was waiting for a complete repository refresh before acknowledging the UI, which left its modal blocking input. Recovery now acknowledges once the attachment state is saved and refreshes repositories afterward. Resume progress uses a dismissible notification and a nonmodal details window, with a spinner, current item, counts and per-row waiting/resuming/resumed/failed states supplied by broker progress events. Command recovery recreates missing attached-terminal columns using the saved worktree path, registers command IDs and running state immediately, and restores their names. A headless stalled-request test verifies that users can hide/reopen details and interact with the app while restore is pending. 137 routing/restore tests and two broker restart/progress tests passed.

A separately blocked Treetop conversation was traced with Windows Restart Manager to Codex app-server daemon PID 44416 (started Oct 30), outside the Treetop broker. Its writer lock was left intact; no external Codex process was terminated.

2026-11-13: Codex CLI resume recovery. A conversation repeatedly stalled through
the shared Codex app server but resumed successfully with `--no-daemon`. The CLI
surface now offers a dismissible warning after its visible Resuming status remains
for 20 seconds, plus a “Resume without shared server” menu action. Neither performs
an automatic retry. Explicit retry waits for Stop confirmation for that terminal
before starting a replacement; rejected Stop retains the original attempt. The
standalone choice is stored in daemon preferences per daemon/session and applies
to future inline and external-terminal resumes. Detection reads the live viewport,
not output silence or old scrollback; hidden terminals defer the warning. No
production daemon, broker, or user session was restarted while implementing this.
Validation: 48 terminal/reconnect/write-buffer tests passed; the focused browser
test verifies the delayed warning, no automatic restart, failed Stop preservation,
menu retry, stop-before-spawn ordering, and preference persistence after reload.


2026-11-04: Fresh CLI identity correction. Global activity was assigning the first unstamped column in a cwd to any active conversation, including external conversations never opened in Treetop. Removed that fallback: only the exact preassigned provider ID may stamp a fresh column. Codex CLI has no preassigned ID here, so it retains its live terminal attachment and is not automatically promoted from global activity. Reliable Codex transcript association/full-stop resume remains dependent on adding an authoritative per-terminal identity channel; timestamps/cwd are insufficient. Regression tests reproduce external Codex/Claude adoption, reject mismatched preassigned IDs and concurrent-column guessing, and retain the explicit Claude reload/resume round trip. Storage tests: 221 passed; routing tests: 135 passed.

Stop follow-up: broker logs show an explicit terminal stop at 08:02:57 UTC followed by CLI resume at 08:03:08 in needle-haystack. The CLI uses --remote unix://, so killing its PTY does not interrupt work hosted by the shared Codex daemon. Both HTTP DELETE and WebSocket Stop now check the exact owned loaded thread, fetch only its newest turn metadata, interrupt an in-progress turn, and only then kill the terminal. No thread/resume or external daemon termination is used. An unidentified remote CLI reports that Stop cannot be confirmed rather than guessing a conversation. 49 adapter tests pass, covering interrupt/kill ordering, failure preservation, idle/unloaded sessions, ordinary shells, and unidentified terminals.

2026-11-17: Codex rejects private --remote WebSocket URLs containing a path before
connecting. Each CLI identity proxy now exposes the root URL of its dedicated
ephemeral loopback port, retaining the single-client restriction. Stop recognizes
both the new root endpoints and existing legacy proxy paths. The 53 adapter tests
pass, including root URL shape, exact startup identity and stop ordering. The
production broker was left untouched; its transport fix needs a planned broker
update before new CLI launches use it.

### Claude identity on broker recovery

A saved Claude terminal can carry the `--session-id` used for its initial
launch. Broker recovery now uses one `--resume` for the recorded conversation
owner and drops launch-time session selection and fork flags. Repeated recovery
of the same conversation keeps the restored command stable.
