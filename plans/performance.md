# performance.md — frontend perf findings + open work

### 2026-10-27: bounded splash and early project-list reveal

Reveal after the local project manifest rather than waiting for every git scan
and remote project to finish. Keep the two-second minimum and cap project-list
waiting at ten seconds; reduce/skip the fade when the cap is reached. The initial
load's existing completion callback remains an error/legacy-response fallback.
Three timing tests cover fast readiness, slower readiness, and a missing list.
Prepare native version 0.1.3 using the existing release-branch workflow.

### 2026-10-26: startup splash waits for project loading

main.ts previously removed the splash after mount/tick, before App's initial
project stream finished. App now signals when its initial load settles (including
handled errors); main waits for that signal and a concurrent two-second minimum
before the existing artwork/backdrop fade. Projects continue loading during the
minimum interval. Two timing regressions pass and App compiles; no native build
or running-app restart performed.

### 2026-10-26: native macOS menu-bar icon

The menu bar reused the opaque square app icon at 16 points with template mode
disabled. Package a separate transparent SVG-derived canopy mask as tray.png,
use macOS template rendering and a 24x18-point icon-only layout. Windows retains
its existing ICO and title. Generate only this asset with
`node scripts/generate-icons.mjs --tray-only`. All six icon tests pass, including
transparent monochrome pixels and Retina dimensions; native macOS appearance
still needs confirmation on a Mac. No installer build or app restart performed.

### 2026-10-26: browser CI tail-follow and preview synchronization

The failed CI run left WebKit 15px short of the completed transcript tail.
A regression shrinking the viewport without new output reproduced the failure.
Use the actual scroll height instead of an oversized offset and observe viewport
resizes while following; disconnect the observer on replacement/disposal and
leave paused readers alone. This adds a layout read only when scrolling to end.
The Windows diff-preview test also raced native details toggles against Svelte's
lazy group body; wait for those states to agree before opening and hovering.
All 47 lifecycle cases pass in both WebKit and Chromium on Windows, alongside
64 scroll unit tests. Prepare version 0.1.2 as a draft; no native build or
production restart was performed.

The subsequent macOS CI run exposed late row reflow with unchanged viewport
height (Windows CI passed). Observe mounted row sizes as well as the viewport,
refresh that bounded observer set on direct-child changes, and disconnect both
observers on replacement/disposal. The browser regression now verifies that the
viewport really shrinks and also grows a row without new transcript output.
An additional unit regression covers a small resize scroll arriving before the
observer: exact-end following must not accept the ordinary four-pixel tolerance.

Living notes on the supergit dashboard renderer-process performance.
Started after Chrome Helper sat at 70-100% CPU with the tab in focus
and a few sessions/worktrees on screen. Updated as we apply fixes and
re-record traces.

## Perf-goal run contract

Any broad performance goal run must leave behind evidence, not just a
series of plausible commits. Use `plans/perf-goal.json` as the append-only
run log. Each candidate commit needs:

- the exact scenario measured (`cold-start`, `dock-same-item-repeat`,
  `dock-random-navigation`, `open-column`, `terminal-start`, `image-paste`,
  `notes-heavy-scroll`, `events-analyze`, `idle-visible`, `typing-visible`);
- before/after numbers from the same workspace copy, browser, viewport,
  and build mode;
- the commit hash, files touched, and a short hypothesis;
- a pass/fail verdict based on the metric delta and the UX guardrails
  below;
- links or paths to trace/console/network artifacts when available.

Measure these families on every broad run:

- **Interaction latency:** click-to-settle p50/p95/max, long tasks,
  dropped/late animation frames, and whether repeated navigation to the
  same item is idempotent.
- **Main-thread cost:** Chrome trace totals for Scripting, Rendering,
  StyleRecalc, Layout, Paint, PaintImage, Layerize, UpdateLayer, and max
  task duration.
- **Compositor/animation cost:** active animation count by group,
  layer count / Layerize per second, and DebugPanel marker segments
  (`all`, `dock-arrows`, `sleep-z`, `working-pill`, etc.).
- **Network/API pressure:** request rate, in-flight max, route p50/p95/max,
  cancelled/pending requests, and response bytes for `/api/repos`,
  `/api/sessions/batch`, `/api/events`, `/api/terminals`, `/api/shells`,
  `/api/messages`, `/api/notes`, `/api/image`, and `/api/debug/analyze`
  when present.
- **Daemon/process health:** daemon RSS/heap, event-loop delay, child
  process count, terminal helper queues, PTY first-output time, and
  terminal WebSocket backpressure/backlog.
- **Correctness/visual guardrails:** no blank panes, no lost terminal or
  visual sessions, no broken image paste/preview, no note/sticker
  mis-anchoring, no scroll-position drift, no missing file-link handling,
  and no visible animation/affordance removal unless the UX change is
  explicitly requested.

Do not count a commit as a perf win if it only removes, pauses, hides, or
dims a visible feature/animation. If a run proposes gating visible work,
the JSON entry must prove the gate is invisible at the point of use (for
example, offscreen-only with a browser smoke check showing the animation is
already running before it enters view).

## TL;DR

Three perf traces taken over ~24 hours, ~4-9 seconds each on the prod
build (`bun run start` on `:27787`). Numbers below are main-thread
time on `CrRendererMain` as a fraction of wall-clock recording time.

| Phase | Paint | PaintImage | Layerize | UpdateLayer | Notes |
|---|---|---|---|---|---|
| Baseline (2026-05-16) | **45%** | 3156 events | 6% | 13634 events | masks + animated conics dominate Paint |
| After badge/hot fix (2026-05-16) | 33% | 0 | 27% | 6001 | Paint down 33%, traded for Layerize ↑ |
| After idle-pill + drop will-change (2026-05-17) | **11%** | low | **39%** | — | Paint largely solved; Layerize is the new bottleneck |
| After tab-visibility pause (2026-05-19) | TBD | TBD | TBD | TBD | targets background-tab cost specifically |

Net wins so far: Paint **45% → 11%**, PaintImage events **3156 → 0**.
Net regression: Layerize **6% → 39%** — fixing one moved cost to the
compositor's layer-tree management.

## The 2026-06-26 broad perf pass — what worked, what regressed, the rules

A 65-commit pass (`dd83850`…`2692e9d`) made Treetop "truly much better" but also
caused a wave of regressions we then spent days fixing (see
[offscreen-deferral-regressions.md](./offscreen-deferral-regressions.md)). This
section distills the durable lessons so we get the wins next time without the
regressions.

### What actually moved the needle

**UI (renderer):**
- **Visibility-gating** — defer render / poll / image-decode / summary fetch for
  offscreen columns and rows. `4d61ab6` (the big one: 48 columns → 1 mounted
  xterm at startup, zero startup long tasks), `5663d62`, `5de3a40`, `6acbfa8`,
  `e8bfe8d`, `7e15fe0`.
- **Lazy-mount collapsed UI** — `<details>` bodies / work foldouts render only
  when open. `eefeb75`, `d612aff`.
- **Layout containment** — `contain: layout paint style` + `content-visibility`
  on *contained leaf* subtrees (markdown code frames). `eba02e7`, `ab658ba`.
- **Avoid forced reflow** — write-only scroll (`scrollTop = 1e9`, let the
  browser clamp) instead of read-then-write inside rAF/observers. `314b42c`,
  `d06e3ec`.
- **Cache across remount + short-circuit on identity** — poller body/etag LRU,
  daemon returns pre-parsed session so the client skips `JSON.parse`, reference
  equality before expensive `JSON.stringify` signatures. `b283da2`, `d7125e9`,
  `ce47651`, `82da3f2`.

**Daemon:**
- **One shared concurrency limiter for cold fanout** — unbounded `Promise.all`
  over git/FS work is a thundering herd that spikes RSS to GBs and stalls the
  single event loop, starving PTY spawns. `createLimiter(8)`. `f96f1f5`,
  `3b527c0`.
- **Make speculative work conditional** — don't run git/IO eagerly "for the
  happy path" when it usually errors; gate on cheap predicates already in hand
  (e.g. only fetch ahead-log when `ahead>0`). `dd83850`.
- **Never block a route on a slow background scan** — serve last-good
  immediately, refresh async: fire-and-forget (`5fda982`) or
  stale-while-revalidate (`15324c4`, new `async-cache.ts`).
- **TTL is a safety net, not the invalidator** — when an fs-watcher already
  invalidates, push the time-TTL long (30s → 10min) so heartbeat polls don't
  re-trigger the whole fanout. `4537cae`, `ec622b4`.
- **Debounce trailing, not leading; respect the client's connection budget.**
  `d15910e`, `0ba526f`.

### The regression pattern (read this before the next perf pass)

**Every "stop doing work for offscreen/hidden things" optimization broke
something that *relied on* that work.** The cost you remove is often
load-bearing:

- **Unmounting offscreen things destroys geometry that other code measures.**
  Excluding offscreen rows/notes from the layout (`ffaaea0`, `538cae9`) broke
  sticky-note anchor positioning → notes drift on scroll. Fixed by keeping them
  in the anchor layout (`70045c2`, `dc79e63`).
- **`content-visibility:auto` on a subtree whose box is read elsewhere gives it
  synthetic geometry** → wrong scroll targets / anchors. Safe on contained
  leaves, *not* on session columns whose scroll math is read. (`afa1ca4`
  reverted by `dc79e63`.)
- **Deferring the renderer kills the resource lifecycle it owned.** Unmounting
  `TerminalView` dropped the last WS subscriber → daemon grace-reaped the PTY →
  agents died offscreen. Mitigation: a muted **"hold" socket** that keeps the
  subscription alive while the expensive renderer is unmounted (`4d61ab6`, then
  the hold-socket fixes in `3de74db`).
- **Mode/state that arrived before the replay window is lost on reattach.** A
  remounted xterm only gets the recent scrollback, so a TUI's early
  `\x1b[?2004h` (bracketed paste) was gone → multi-line paste submits at the
  first newline (#10). Fix: track + re-assert DEC private modes on reattach.
- **Cache/SWR/long-TTL trade freshness for latency** → stale dirty/ahead badges,
  late-appearing sessions, stale-on-first-open. The 30s→10min worktree TTL plus
  a saturated git limiter is exactly the "dirty badge stale ~30s with many
  repos" bug (#11); fixed with per-worktree coalescing + a priority lane.
- **"Idle/decorative" animations are real liveness cues, not waste.** Killing
  them (agent-pill pulse, dock-arrow bounce) read as the app being frozen
  (`e8a2cda` restored them).

### Rules for the next pass
1. **Gate the cost, keep the box and the subscription.** Render a placeholder
   div that preserves geometry; keep a cheap "hold" connection for anything
   with a server-side lifecycle (PTY, etag, modes).
2. **If you unmount it, ask what *measured* it** — anchors, scroll math, vines,
   dock backdrop. Keep those inputs alive.
3. **`contain`/`content-visibility` only on subtrees whose box nothing reads.**
4. **Cache freshness needs a correctness test on the invalidation path** — the
   only cache commits that didn't regress are the ones that tested staleness.
5. **A long TTL assumes the watcher never misses; pair it with a priority/poll
   path for the thing the user is looking at.**
6. **Treat visible animation as product** (`perf-goal.json` codifies this:
   dimming a visible animation is a regression, not a win).
7. **Make gating decisions pure + tested** (`shouldMountStickyNote`,
   `nextCachedSessionSummaryRequest`, `planWorktreeRecompute`,
   `selectSessionsForBackgroundSpawn`).

**Session transcript scrolling (2026-09-01):** `SessionView` had two competing
vertical scroll authorities: the transcript and the live `Worked for…` body,
plus their tail/pause state spread across the component. Live app-server
updates could therefore preserve one scroll position while moving the other.
The durable shape is one `.messages` scroller owned by
`session-scroll-controller.ts`; a live work body may have bounded overflow so
its summary and the preceding user turn remain visible, but its tail/pause state
belongs to that same controller rather than a second component-level authority.
Paused updates anchor the deepest visible stable transcript row across the
Svelte update. In both regular and zen layouts, an unpaused live work round
anchors its summary near the viewport top while reserving a small tail of the
preceding user turn plus their real inter-row gap above it. The reserved tail
is capped rather than scaling to 35% of the viewport, which had left the work
surface visibly too low. Viewed images remain in their timeline entries; do
not duplicate them into a gallery after the work summary, because that changes
the tail geometry as images decode. Completed responses return to ordinary
bottom-tail following.

Transcript previews resolve literal shell path assignments before requesting
downloaded images. A failed thumbnail request started during a tool call
can retry at completion. Local file URLs can supply the working directory
for relative destinations. A failed standalone download does not suggest
a preview from a previous file at the same path. Unavailable files show
the same status in the transcript and in the image viewer.

Markdown image destinations resolve against the session directory and use
the owning daemon's image endpoint. The transcript's Markdown cache includes
the directory and daemon, and token traversal runs only for text with image
syntax. Missing local images show an inline status with their description.

An explicit tail-follow request is sticky until its scheduled correction runs.
Sending an app-server message first forces follow, then the optimistic user row
changes the reactive tail key; that second update must coalesce with, not erase,
the pending force. Otherwise the newly grown DOM already looks far from the end
and the send leaves the reader behind even though they were following the tail.

Bounded live-work reflow can anchor both scroll areas while leaving the outer
content and viewport heights unchanged. Classify that movement using the live
body's geometry too, in either scroll-event order; its layout marker must expire
even if selection cancels the correction. Independently paused bodies cannot
provide this evidence because their cached geometry may be stale. Downward wheel
input retires pending follow only when it actually moves in that direction;
an end-of-content gesture must not cancel output still being rendered. The
end-jump control selects exact-end alignment, a separate mode from default
live-work following.

Action groups retain the identity of their first entry while growing. Using the
last entry as part of the key replaces the entire open group on every append,
losing its browser scroll anchor before the next follow correction. Native
scroll notifications with unchanged position must not initiate history prefetch:
that operation intentionally pauses following for a reader exploring older
messages. History restoration records its programmatic position so fractional
browser rounding is not interpreted as an upward reader gesture.

Nested row identity belongs to its primary message, so pairing a result updates
the row rather than replacing it. Composite DOM anchors use lossless string
serialization; control characters cannot be looked up through CSS escaping.
Steering and hidden records do not start new transcript turns. Both render
windows and incremental replay retain the ordinary prompt and its start prefix.
Replay requires the same absolute message-index base; a changed base or a
canonical prefix that needs preceding parser state requires a fresh projection
of the supplied window. Promptless windows retain their bounded tail.

## Mechanics — what each Chrome phase actually costs

Useful background for anyone touching the always-on chrome:

- **Paint** runs whenever a layer's pixel content changes. Properties
  that animate paint cost: `background`, `background-color`,
  `border-color`, `box-shadow`, any gradient stop/angle (including
  `@property`-registered custom props inside a `conic-gradient`).
- **PaintImage** is a sub-phase of Paint. CSS background-image (incl.
  conic / linear gradients) and `<img>` rasterization fire here.
- **Layerize** rebuilds the compositor's layer tree. Triggered by:
  `will-change` toggling, `transform`/`opacity` animations
  starting/stopping, z-index re-ordering, position changes, and the
  raw count of composited layers (more layers → longer walk per
  rebuild).
- **UpdateLayer** is the per-frame "this layer's display list
  changed" event. High counts at steady state mean something is
  invalidating frequently.

What's **free**: `transform` and `opacity` animations on elements
that already have their own compositor layer. These bypass Paint
entirely and only cost a tiny per-frame matrix update.

What's **expensive**:
- CSS masks (`-webkit-mask`, `mask`, `mask-composite`) — defeat layer
  promotion of children, force per-frame paint of the masked element.
- Animating `border-color`, `box-shadow`, `background-color`, or any
  gradient stop / angle (including @property tricks) — paint-time.
- Forcing `will-change` on many tiny elements — inflates the layer
  tree, multiplies Layerize cost per frame.

## Fixes applied

In commit order. Each links to the rationale in the diff.

1. **`8ff748f`** — drop CSS masks on status-badge ahead/behind sweeps,
   and on the `.actions-btn.hot` rotating border. Replaced masked
   pseudos with edge-strip pseudos (badges) and with a transform-
   rotated static conic + ::after hole (hot button). Paint dropped
   45% → 33%, PaintImage zeroed out.
2. **`7d7e9a7`** — replace `.agent-pill.idle`'s `border-color`
   animation with an opacity-pulsing pseudo overlay; remove the
   `will-change: transform` hints that inflated the layer tree.
   Paint dropped 33% → 11%. Layerize went *up* because we now have
   more composited layers (each idle pill + badge has its own).
3. **(pending commit)** — pause all CSS animations when the tab is
   hidden, via a `body.tab-hidden` class toggled from
   `visibilitychange`. Chrome already throttles JS in hidden tabs but
   keeps CSS animations running; pausing them drops background-tab
   cost to ~0.
4. **(pending commit)** — favicon spinner uses a reused `<canvas>`
   element rather than `document.createElement('canvas')` per tick.
   Smaller win (PNG-encode dominates), but kills GC churn.

## Reverts / things we tried that didn't work

- **Transform-rotated static conic on `.agent-pill.working::before`.**
  Worked for the squarer `.actions-btn.hot` (which is ~150×43), but
  on the much wider/shorter pill the rotating arc swept
  non-uniformly — fast across the long edges and slow at the short
  ones, with visible kinks at corners. Reverted to the original
  `@property`-animated `from` angle. Trade-off accepted: this pseudo
  repaints every frame *only while an agent turn is in flight* (i.e.
  transient), so the cost is bounded. See SessionHeader.svelte for
  the comment block explaining why we keep it.

## Open TODOs — ranked by impact

### High-impact

- [ ] **Cap idle-pill animations by visibility / row count.** The
      `.agent-pill.idle::before` opacity pulse is composited, so each
      one is cheap on its own, but with N rows × M sessions per row
      the layer count balloons and shows up as Layerize cost. Options:
      (a) IntersectionObserver to drop the `.idle` class when the row
      is fully offscreen; (b) hard-cap: only the first ~20 rows get
      the pulse, the rest get a static dim border. (a) is more
      principled; (b) is a 4-line change.
- [ ] **Optimize the `.idle` pulse without removing it.** The pulse is a
      visible liveness affordance. Perf work may make it cheaper or gate it
      only while truly offscreen, but removing/dimming it is a UX regression
      unless explicitly requested.
- [ ] **Audit the layer count.** Open DevTools → Rendering →
      Layer borders on a populated dashboard and count the green
      borders. If it's in the hundreds, that's the Layerize budget
      spent. Suspects to verify aren't over-promoted: status-badge
      edge strips (2 per badge), idle-pill overlay (1 per idle pill),
      hot/warm button pseudos, the dock dots.

### Medium-impact

- [ ] **`.actions-btn.warm` `box-shadow` pulse.** Animates an inset
      `box-shadow` — paint-time, always-on while any TUI is warm.
      Same trick as the hot button: an opacity-pulsing pseudo overlay
      with a static box-shadow would composite. Hasn't shown up as a
      dominant cost in traces yet because the user hasn't had warm
      TUIs at record time, but worth fixing prophylactically.
- [ ] **`.status-badge-ahead.pulsate` `background` blink.** Discrete-
      keyframe (snap-on/snap-off) so it only paints at transitions
      (~6/s per pulsing badge), but still paint. Could be done with
      opacity on a pseudo overlay if it ever shows up hot.
- [ ] **xterm.js renderer choice.** Each visible TerminalView's
      `<canvas>` is its own paint surface. If many terminals are
      visible and streaming, this contributes. Check whether we're
      on the WebGL renderer addon (cheaper for active terminals) vs
      the default DOM renderer.
- [ ] **Honor `prefers-reduced-motion` globally.** We have per-
      component `@media` blocks already; verify the user's OS setting
      is being honored end-to-end on the dashboard.

### Low-impact (won't move the needle alone, do alongside)

- [x] **Favicon spinner — REMOVED entirely (2026-06-09).** Rather than
      cache encoded frames, the whole canvas/`toDataURL`/DOMParser favicon
      subsystem was deleted from `awaitingBadge.ts` (~520 lines). A trace
      showed it as a steady `toDataURL` (220ms) + `parseFromString` (85ms)
      renderer cost for a signal the `(N)` title prefix + native dock badge
      (`navigator.setAppBadge`) already provide. The favicon is now the
      static `/favicon.svg`; `awaitingBadge.ts` keeps only the cheap
      title/meta/dock surfaces. See "Layerize storm during typing" below.
- [ ] **SessionView polling.** Every open SessionView fetches
      `/api/session` + `/api/inflight` every 2s and rebuilds the full
      transcript reactive tree. With many open sessions this adds up
      to noticeable JS time on each tick. Could move to a single
      shared SSE stream that diffs into per-session stores.
### Medium-impact (new)

- [ ] **active-sends polling per session.** Every open Claude session
      polls `/api/active-sends?sessionId=<id>` regardless of whether
      the column is scrolled into view. With 4+ TUIs open that's 4+
      concurrent polls. Should use IntersectionObserver to only poll
      for visible columns — offscreen sessions don't need real-time
      send-state. Same pattern as the idle-pill visibility cap above.
- [ ] **`StickyNotesLayer` RAF loops.** Already self-gated (stop when
      no transitions are active), but watch for accidental always-on
      loops.

### Backend responsiveness after long-running Treetop sessions (2026-06-10)

Runtime probes on the native app after ~2h showed the daemon itself was still
answering tiny routes quickly (`/api/debug/mem` ~1-2ms, `/api/shell-default`
~1ms), with modest RSS (~200MB) and single-digit CPU. The suspicious evidence
was instead TCP backpressure: several `supergit:27787 -> WebKit` localhost
connections had multi-MB send queues, with matching WebKit receive queues.
That means PTY/SSE data had reached the browser process but WebKit was not
draining it promptly, which can make later UI work appear to arrive minutes
late.

Fixes landed in source:

- Add a short completed-result cache around `sharedDetectAgents()` (`10s`,
  configurable with `SUPERGIT_AGENTS_CACHE_MS`) so frequent `/api/repos`
  rebuilds do not re-walk hundreds of agent JSONLs every few seconds.
- Add terminal WebSocket backpressure handling: when Bun reports a terminal
  socket is backpressured, subsequent PTY output is held in a per-socket
  backlog and flushed on WebSocket `drain`; later fixes made this queue
  lossless and shifted pressure relief upstream to terminal visibility
  pausing.

Follow-up terminal backpressure fix (2026-06-10):

- Hidden terminal columns no longer drop off-screen output. The browser-side
  `TerminalWriteBuffer` preserves byte order and asks the caller to flush when
  its cap is reached; the daemon-side visibility pause is what prevents
  far-off-screen terminals from continuously forcing hidden parse/render work.
- Repro showed the renderer fix was not the whole root cause: with 10 hidden
  terminals streaming, the browser sent a 1MB paste immediately but the target
  PTY did not echo it within 20s. Hidden TerminalViews now send visibility
  control frames to the daemon; when a PTY has no visible subscribers, the
  Node/Go helper pauses PTY output delivery instead of draining/dropping it.
  The same repro now delivers the 1MB paste to the target PTY in ~25ms while
  hidden terminals avoid helper/stdout flood. No terminal bytes are discarded;
  a very chatty far-hidden process may block on its PTY until revealed.
- "Visible" is intentionally generous: the TerminalView observer uses an
  expanded root margin so nearby off-screen columns keep output flowing before
  they are literally on-screen. Only far-off-screen noisy columns are muted.

## Daemon-side: the cold-start enrich storm

Everything above is the renderer (Chrome/WebKit) process. This section is
the **daemon** + **startup** path — a different process, different
bottleneck, found 2026-05-31 while debugging "a visible repo's TUI won't
connect after a restart."

### Symptom

After a daemon restart, the topmost/visible repo's terminal fails with
"Terminal didn't start within 10s" while off-screen repos start fine.
Daemon RSS briefly spikes to ~3.6 GB (transient — falls back to ~130 MB
once startup settles), and `/api/repos` enrich logs show 1–5.6 s per
call.

### Root cause — a cold-start thundering herd (NOT the renderer)

On restart, three things hit at once:

1. Every column respawns its PTY → simultaneous `POST /api/terminals`.
2. `/api/repos` enrich (`server.ts`) fans out `getWorktreeDetails` — a
   git subprocess + output parse — over **every worktree of every repo**
   via nested `Promise.all`, on a cold cache. Dozens-to-hundreds of
   concurrent git spawns + large output buffers → the RSS spike + a
   stalled single Bun event loop.
3. The visible/topmost repo also kicks off its `visible-fetch` loop
   (`/api/fetch` → git fetch + another `/api/repos` rebuild) the instant
   it's on screen — competing with its own terminal spawn.

A stalled event loop can't answer `POST /api/terminals` within the
client's 10 s guard → the column aborts. The visible repo loses most
often (it adds load #3 to its own spawn moment).

**Do NOT re-blame** the off-screen-terminal-buffer / idle-animation /
off-screen-row-animation work — those are no-ops for a *visible*
terminal (the spawn guard clears on `ws.onopen`, independent of render).

### Fixes applied (2026-05-31, four separate revertable commits)

| Commit | Layer | Change | Knob |
|---|---|---|---|
| `74f5945` | UI | Terminal spawn retries instead of hard-failing at 10 s; stays in "starting" | `MAX_SPAWN_ATTEMPTS=3` (`TerminalView.svelte`) |
| `28cbe01` | UI | Defer a repo's first `visible-fetch` past a startup grace window | `STARTUP_FETCH_GRACE_MS=12_000` (`App.svelte`) |
| `1c80116` | daemon | Cap concurrent cold `getWorktreeDetails` git ops (cache hits bypass) | `WORKTREE_DETAILS_CONCURRENCY=8` (`server.ts`, `concurrency.ts`) |
| `3716f20` | launcher | Daily-rotate `~/.config/supergit/daemon-YYYY-MM-DD.log`, keep newest 5 | `log-rotation.ts`, `src/electrobun/index.ts` |

`#1c80116` is the root-cause fix (flattens the spike); `#28cbe01` stops
the visible repo competing with itself; `#74f5945` makes the client
forgiving of a briefly-busy daemon. `#3716f20` is the unbounded-log
housekeeping that surfaced alongside.

**Note:** `#1c80116` (daemon) and `#3716f20` (launcher) only take effect
after a **native** rebuild (`electrobun build`), not an SPA-only
`vite build`.

**Build smoke regression (2026-09-01):** the native smoke daemon starts from
a temporary copy of the default workspace. That copy accidentally included
`.debugging/` (1.8 GB locally), so the daemon remained in its pre-log copy on a
nearly full disk and the smoke probe timed out after 10 seconds. Temporary
workspaces now exclude `.debugging/`, like logs and other runtime-only state.
Codex RPC recordings inside that directory are also segmented at 256 MiB and
evict the oldest recording files before their aggregate size exceeds 2 GiB;
the in-memory replay buffer remains independently bounded by frame count.

### Held daemon RSS — the token-scan dead cache (the real ~2.9 GB)

Separate from the cold-start spike above: after the restart fixes landed,
the daemon still sat at a **flat ~2.9 GB RSS** (V8 heap only ~115 MB → the
rest is native, held). Tracked it to the **token usage scan**, not the
`/api/repos` enrich (that one is correctly cached: detectAgents 10 s +
mtime, daily-totals keyed on `mtimeMs`).

Real evidence from the daemon log:

```
[usage] scanToken MISS 435ms  300401KB 110876lines 27429parsed  …/needle-cloud/…jsonl
[usage] topSessions  considered=368 scanned=84 hits=0  scan-sum=10428ms
```

`/api/agent-usage/claude-top-sessions` → `topClaudeSessionsByTokens` →
`scanClaudeSessionTokenTotals` (`agent-usage.ts`) **fully `readFile`s**
each in-window Claude JSONL to sum tokens — including a **300 MB** session
(→ ~600 MB–1.2 GB as a UTF‑16 string). The per-session cache key was
`${path}|${sinceMs}` with `sinceMs = now - WEEK_MS` from raw `Date.now()`,
so the key changed every call → **`hits=0`**, every session re-read on
every poll, allocator holds the freed buffers → the 2.9 GB. Almost
certainly a regression introduced with the usage chip/chime feature.

**Fix #1 (done) — `1c63c30`:** quantize `now` to the hour
(`floorToHourMs`) before deriving the window, so the cache key is stable
within the hour and unchanged sessions hit cache. 7-day edge still
advances hourly. Unit-tested. Daemon-side → needs a native rebuild.

### Open TODOs — daemon token scan (ranked)

- [ ] **Verify #1's impact.** After a native rebuild, confirm `scanToken`
      flips `MISS → HIT`, `topSessions … hits= > 0`, and RSS drops well
      below 2.9 GB. If it does, #2/#3 may be unnecessary.
- [ ] **#2 Incremental accumulation for active sessions.** Even with #1,
      a *growing* session's mtime changes every message → full re-read of
      the whole (possibly 300 MB) file. Cache running token totals + a
      byte offset per file (the user-scan path in `agents.ts` already does
      this) and add only the new bytes' tokens on change.
- [ ] **#3 Stream instead of `readFile`-into-string (the Go angle).** For
      files over some size threshold, stream line-by-line
      (`Bun.file().stream()`, already used at `agents.ts:894`) or hand off
      to the Go helper so peak memory is bounded regardless of file size.
      Matches `go-sessions-import.md` / the Go-scanner plan.
- [ ] **#4 Throttle scope.** `considered=368, scanned=84` — cap to
      visible/active sessions or top-N by recency rather than every
      in-window session.

### Open TODOs — daemon cold-start (earlier)

- [ ] **Tune `WORKTREE_DETAILS_CONCURRENCY`.** 8 is a guess; raise if cold
      `/api/repos` feels slow, lower if the worktree-fan-out spike returns.
- [ ] **Stagger startup PTY respawns** rather than firing all columns at
      once, as a complementary smoothing of the herd.

## Processes panel: CPU read too high, and watching it cost CPU

Found 2026-06-01 from a screenshot: two idle Claude TUIs in the Processes
popover reading **36% / 27% CPU** (group total 63%) while showing
"idle 9s", with a `powershell` row visible in the same list.

### Two separate problems

1. **The CPU number was per-core, not per-machine.** Both samplers report
   "% of a single core": `ps -o pcpu` (macOS/Linux) and Windows'
   `Win32_PerfFormattedData_PerfProc_Process.PercentProcessorTime` *sum*
   across logical processors (ceiling `100 × coreCount`). Windows does
   **not** normalise it — the old comment in `procs.ts` claiming it did was
   wrong. So `36%` meant "~⅓ of one core," which Task Manager (which divides
   by core count) shows as ~2–3% on a 16-thread box. The panel structurally
   read several × higher than the number the user compares against.
   - `"idle Ns"` is `now − lastOutputAt` (`ProcessList.svelte`) — time since
     the TUI last *printed*, **not** "doing nothing." An Ink/React TUI
     re-rendering a spinner burns real CPU while "idle" by that metric.
2. **The monitor inflated its own reading.** Each `/api/processes` poll ran
   *two* PowerShell passes — `sampleProcs` (perf counters) **and**
   `discoverRepoProcesses` (full-machine `Win32_Process` enumeration **plus**
   a `git worktree list` per repo) — at a **2s** open-panel cadence. The
   `powershell` row in the screenshot is that discovery query matching its
   own command line (its `$rp` literal contains the repo paths).

### Fixes applied (2026-06-01)

| Layer | Change | Where |
|---|---|---|
| daemon | `normalizeCpuPercent(perCore, cpuCount)` divides every CPU reading by `os.cpus().length` so the column is machine-relative (matches Task Manager / Activity Monitor). Applied to both `sampleProcs` branches + the Unix `discoverRepoProcesses` parse. Cross-platform. | `procs.ts` |
| daemon | `throttleAsync` wraps the heavy external scan in an **8s** TTL cache (shared in-flight, retry-on-failure); TUI rows stay fresh every poll. Stops re-enumerating every process twice a poll. | `procs.ts`, `server.ts` (`externalProcessRows`, `EXTERNAL_SCAN_TTL_MS`) |
| UI | Open-panel poll cadence `FAST_MS` **2s → 5s**. The shown CPU% is a 30s trailing average (`CPU_AVG_WINDOW_MS`), so 5s granularity is plenty and the spawn rate drops ~60%. | `ProcessList.svelte` |

All three pure parts are unit-tested (`procs.test.ts`:
`normalizeCpuPercent`, `throttleAsync`, `sampleProcs` sanity). Daemon-side
changes need a native rebuild to reach prod.

### Open TODOs — Processes panel

- [ ] **Recalibrate the hot/warm CPU thresholds.** `TUI_HOT_CPU_PERCENT=50`
      / `WARM=30` (`ProcessList.svelte`) were tuned against the old per-core
      scale; now that the value is machine-relative they trip far less
      often. Decide whether 50%/30% *of the whole machine* is the right
      "hot" bar or lower it.
- [ ] **Collapse the two PowerShell passes into one spawn.** Even throttled,
      an external scan still spawns `powershell.exe` twice (perf counters +
      `Win32_Process`). A single PS invocation returning both would halve the
      remaining startup cost.

## Layerize storm during typing (2026-06-09)

Trace `Trace-20260609T104714.json` (10.5s, prod build), recorded because the
dashboard felt slow **while typing** (in a session terminal). Main-thread
breakdown:

| Phase | %wall | Detail |
|---|---|---|
| **Layerize** | **54%** (197×, ~29ms each) | full compositor layer-tree rebuild — **once per frame** |
| serviceScriptedAnimations / RAF | 19% | always-on CSS animations + overlay reposition |
| `querySelector` (native, self) | 1806ms | overlay/badge position queries |
| `getBoundingClientRect` | 200ms | forced reflow in the same reads |

Paint was only 3% — the round-1/2 paint fixes held. The new bottleneck is
**Layerize**, exactly as predicted.

### Root cause

Measured **376 composited layers** (max UpdateLayer-per-commit). Two things
compound into a ~56ms/frame (~18fps) typing experience:

1. **376 layers → each Layerize costs ~29ms.** The compositor walks every
   layer on every rebuild. The layers come from the pile of always-on
   `infinite` CSS animations (status-badge spin/edge-flow/blink, dock
   halos/pulses, agent working glow + idle "zZZ" trail, hot/warm buttons),
   each auto-promoting its element. The status-badge pseudos alone were
   ~240 of them (see `.row-offscreen` comment in `worktree-row.css`).
2. **Every keystroke dirties the tree.** 97/100 input events were followed
   by a Layerize within 60ms; the keystroke's Svelte reactive fan-out (the
   effect runner ran 1673×) mutates the DOM and forces a rebuild over all
   376 layers. `body.ui-idle` doesn't help — typing counts as *active*.

### Fixes applied (2026-06-09)

| Change | Where | Effect |
|---|---|---|
| **`body.is-typing` de-promotes the ambient global animations** during keystroke bursts (`animation: none`, so the layers leave the tree). Toggled by a debounced (`TYPING_IDLE_MS=600`) keydown tracker on editable targets, incl. xterm's hidden textarea. | `ui-idle.ts` (`installTypingTracker`/`isEditableTarget`), `styles/base.css`, `App.svelte` | shrinks the Layerize walk *while typing*, then resumes on pause |
| **Favicon spinner removed** (see Low-impact TODO above) | `awaitingBadge.ts` | kills `toDataURL`+`parseFromString` (~3%) |

Note the existing IntersectionObserver gating (`col-visibility.ts` →
`.col-offscreen`, `App.svelte` `rowVisibilityObserver` → `.row-offscreen`)
already de-promotes **off-screen** rows/columns. The 376 layers in this
trace were therefore mostly **on-screen** — which is the gap `body.is-typing`
fills. The two are complementary: offscreen → IO gating; on-screen-while-
typing → `body.is-typing`.

### Lever 1 — the trigger is xterm's DOM renderer (and `contain` scopes it)

A second trace **with `invalidationTracking` enabled** (`Trace-20260609T112325`)
named the per-keystroke culprit unambiguously: **952 `LayoutInvalidationTracking`
events, dominated by `Added/Removed from layout :: #text` (472) and `:: SPAN`
(407)**, with `xterm-bold` / `xterm-cursor-blink` classes. That's xterm.js's
**DOM renderer** (only `addon-fit` + `addon-web-links` are loaded — no
WebGL/canvas addon) **adding and removing the row `<span>`+`#text` nodes on
every keystroke**. Nodes in/out → paint-artifact structure changes → compositing
re-runs → Layerize. (To capture this yourself: `chrome://tracing` → Edit
categories → enable `disabled-by-default-devtools.timeline.invalidationTracking`,
or just click a Layout event in the Performance panel and read its
"Invalidations".)

**`contain: layout paint` on `.xterm-host`** (TerminalView.svelte) was tried as
a cheap CSS-only experiment. Re-trace (`Trace-20260609T160402`) vs the baseline:

| Metric | Baseline | + `contain` |
|---|---|---|
| Typing frame rate | ~18 fps (53ms/frame) | **~37 fps (27ms/frame)** |
| Layerize %wall | 54% | **22%** |
| Layerize **per rebuild** | 28.9ms | **5.8ms** (5×) |
| Layers/commit | 376 | 354 (≈ same) |

The win is **not** fewer layers — it's containment **scoping the compositing
work**. xterm emits hundreds of per-cell `<span>`s; without containment each
per-keystroke layerization weighs them all against the rest of the page.
`contain: paint` collapses the terminal into one isolated paint/stacking
subtree, so those spans stop participating in the global layer-assignment walk.
Correction to the earlier note: Layerize is `O(layer count)` **and**
`O(paint-chunk complexity)`; `contain` cut the latter. The trigger still fires
every keystroke (25/25) — it's just ~5× cheaper now.

### Lever 2 — GPU renderer for visible terminals (shipped 2026-06-09)

A non-DOM renderer removes the trigger *entirely* — typing becomes a contained
canvas re-raster, no structural churn, no per-keystroke Layerize — taking the
remaining 22% toward ~0. The earlier note here picked `@xterm/addon-canvas`
over WebGL because of the ~16-WebGL-contexts-per-page browser cap; that addon
turned out to be **dead for xterm 6** (deprecated upstream in the 5.x line,
peer-dep pinned to `@xterm/xterm ^5.0.0`, never released for 6). The xterm.js
README lists exactly one maintained GPU renderer: `@xterm/addon-webgl` (the
0.19.0 release pairs with xterm 6.0.0; it's what VS Code's terminal uses).

So: **WebGL, with the context cap managed by a slot pool** instead of avoided.

- `terminal-webgl.ts` — `createWebglPool(max, createAddon)`:
  `MAX_WEBGL_TERMINALS = 12` slots (headroom under the ~16 cap). A slot is a
  *count*, not a shared object — each visible terminal creates its own addon/
  canvas/context; disposing frees the budget for the next terminal.
- `TerminalView.svelte` — the existing visibility IntersectionObserver (the
  one that buffers PTY writes off-screen) owns the slot: on-screen → acquire,
  scrolled out / unmounted → release. So a wall of mounted TUIs is fine; only
  on-screen ones hold contexts, and re-acquiring on reveal piggybacks on the
  reveal path's existing flush + refit.
- **Every failure degrades to the DOM renderer** (which keeps the `contain`
  mitigation): no WebGL2 → addon load throws, caught; >12 visible → extras
  stay DOM; browser evicts a context under GPU pressure (other tabs etc.) →
  `onContextLoss` → addon disposed, slot freed, content re-renders from
  xterm's buffer. Pool + wiring pinned by `test/terminal-webgl.test.ts`.

Still to do: re-record a typing trace against a build with the addon to
confirm the per-keystroke Layerize trigger is gone (expect ~22% → ~0).

### Open TODOs — Layerize

- [x] **Re-record after the fix (done 2026-06-09).** `contain: layout paint`
      on `.xterm-host`: Layerize 54%→22%, per-rebuild 28.9ms→5.8ms, typing
      ~18→~37fps. See table above.
- [x] **Swap xterm to a GPU renderer (done 2026-06-09, WebGL not canvas —
      see Lever 2 above).** Removes the per-keystroke Layerize trigger for
      visible terminals (remaining ~22% → expected ~0; re-trace pending).
      The Svelte-scoped `pill-sweep` / `sleep-z-conveyor` (per visible
      session column) also still promote — extend `body.is-typing` with
      `:global()` hooks if they dominate on-screen after this lands.
- [ ] **Shrink the baseline layer count even when not typing.** 376 is high
      at rest. Audit which always-on `infinite` animations genuinely need to
      composite vs. could be paint-cheap or capped by row count.
- [x] **The 1806ms `querySelector` (fixed 2026-06-09).** The hot path wasn't
      the `.session-col` one-shots — it was **StickyNotesLayer**: its
      MutationObserver watches all of `<main>` (`subtree: true`), so xterm's
      per-keystroke/per-chunk DOM churn scheduled a reposition tick every
      frame while any visible TUI streamed, and each tick ran a
      document-wide `querySelector` *per note*, twice (`screenPosFor` +
      `afterUpdate → applyRowMargins`), with interleaved rect reads/writes.
      Three-part fix (`sticky-notes-dom.ts`, pinned by
      `test/sticky-notes-dom.test.ts`):
      1. observer batches entirely inside `.xterm-host` are dropped before
         scheduling (it's `contain: layout` — terminal churn can't move a
         row); with the WebGL renderer those batches mostly vanish anyway,
         this covers DOM-fallback terminals;
      2. one scoped `querySelectorAll` per pass builds a row map
         (`buildAnchorRowMap`/`anchorRowFor`) instead of a document query
         per note; chips likewise resolve via one scoped query;
      3. row rects are read once per row and all reads happen before the
         margin writes, so a pass forces at most one reflow.

## How to record + analyse a trace

1. Reproduce a realistic load (real worktrees, ~1+ active session).
2. Chrome DevTools → Performance → Record → ~5s → Stop.
3. Export the .json (top-right) into `~/Downloads`.
4. Quick analysis with `jq` filtered to the main thread:

   ```sh
   jq -r '
     (if type == "object" and has("traceEvents") then .traceEvents else . end) as $e
     | ([$e[] | select(.name == "thread_name" and .args.name == "CrRendererMain")
          | "\(.pid)/\(.tid)"]) as $mains
     | [$e[] | select(.ph == "X" and .dur != null)
          | . as $ev | select(($mains | index("\($ev.pid)/\($ev.tid)")) != null)] as $main
     | [$main[] | {name, dur}] | group_by(.name)
     | map({name: .[0].name, count: length, total_ms: (map(.dur) | add / 1000)})
     | sort_by(-.total_ms) | .[:20] | .[]
     | "\(.total_ms | floor)ms\t\(.count)\t\(.name)"
   ' ~/Downloads/Trace-YYYYMMDDTHHMMSS.json
   ```

   The `Paint` / `PaintImage` / `Layerize` / `UpdateLayer` numbers are
   the headline.

5. To find *what* is painting (most useful when Paint is dominant):

   ```sh
   jq -r '
     (if type == "object" and has("traceEvents") then .traceEvents else . end) as $e
     | [$e[] | select(.ph == "X" and .name == "Paint" and .args != null)]
     | map(.args.data.nodeName // "?") | group_by(.)
     | map({k: .[0], n: length}) | sort_by(-.n) | .[:15] | .[] | "\(.n)\t\(.k)"
   ' ~/Downloads/Trace-...json
   ```

   The top row is your culprit.

6. **Important:** Trace against the **same build** the user is seeing.
   `bun run start` builds once at startup; if you changed CSS since
   then, restart prod (asking first, per CLAUDE.md) or test the
   change against `bun dev` instead.

## Renderer CPU: per-column session-poll storm (2026-06-05)

**Symptom.** `Supergit Web Content` (the WebKit renderer) pinned at
**55% CPU / 1.5 GB RSS** while the dashboard was open. A 5.85 s Web
Inspector timeline showed the main thread ~50% busy: 1.60 s in script
(758 ms microtasks, 725 ms requestAnimationFrame), 1.30 s in
layout (748 ms recalculate-styles, 109 forced reflows). Network: **165
requests in 5.85 s (~28/s)** — `/api/session` ×78 and `/api/active-sends`
×78, i.e. **~13 Hz each**.

**Root cause — it scales with open columns, not with activity.** Each
`SessionView` runs its **own** `setInterval(2 s)` (`SessionView.svelte`
`onMount`) firing `load()` (`/api/session`) + `refreshInflight()`
(`/api/active-sends`). 13.3 req/s ÷ 0.5 req/s-per-column ⇒ **~27 columns
mounted**, each its own timer + fetch + promise chain + reactive flush.
The idle-gate + ETag/304 already added only help when *idle/unchanged*;
with a wall of columns actively polled the per-column fan-out is the cost.

Two amplifiers:
- `/api/session`'s `load()` is well-guarded (304 + body-equality early
  return) — cheap when unchanged.
- `/api/active-sends`' `refreshInflight()` is **not**: it does
  `inflight = await res.json()` every tick — a *new array even when
  empty* (the normal case) ⇒ a forced reactive re-render per column.
- The scroll-stick `requestAnimationFrame(() => el.scrollTop =
  el.scrollHeight)` reads layout after mutation ⇒ forced reflow ×columns.

### Lever 1 — coalesce N per-column polls into one shared poll *(DOING)*

Collapse the per-column timers/fetches to **one timer + one batched
request per daemon per tick** → O(1) in column count.

- **Daemon:** `POST /api/sessions/batch` `{ sources:[{source,etag?}] }`
  → `{ results:[{source, status:200|304|403, etag?, body?}] }`. Logic
  lives in a testable `getSessionsBatchResults()` in `sessions.ts`
  (reuses the quick stat-ETag short-circuit + `getSessionResponseJson`);
  the route is thin glue (the server monolith is source-text tested only).
- **Client:** a shared `session-poll.ts` store — a single idle-gated,
  resume-aware 2 s timer. Per tick, per `daemonId`: one batch POST for
  all registered sources (dispatch a source's body only when it changes),
  and **one** `GET /api/active-sends` (no `sessionId`, If-None-Match on
  the revision ETag) whose list is sliced to each column — dispatched
  only when that column's slice changes. `SessionView` registers/
  unregisters instead of owning a timer; `load()`/`refreshInflight()`
  stay for event-driven immediate refresh (post-send, resume).

Coalescing active-sends behind the global revision-ETag also removes the
unconditional `inflight` reassignment (folds in much of Lever 3 for free).

### Stuck-request recovery (2026-09-01)

Production diagnostics showed that the shared-poll design still had one
single-flight failure mode: a request without a response kept `runningTick`
settled to neither success nor failure, so every later 2 s tick only joined
that promise. Two restored `POST /api/codex-app/turns` requests had likewise
remained active for more than six hours, consuming browser connections while
session panes appeared never to load. The affected Baker JSONL itself parsed
normally (463 messages, about 1 MB response, 16–17 ms via both direct and
batch endpoints), which separated request starvation from parser cost.

All shared session-poll requests now bound both fetch and body decoding to 15
seconds; a timeout retains cached state and releases the single-flight guard
so the next tick retries. Codex app-server RPCs now reject unanswered requests
after 30 seconds, and the UI turn submission has a 35-second outer deadline so
restored queue draining becomes visibly blocked/retryable instead of holding a
connection indefinitely. Regression tests cover recovery on the next poll and
a late app-server response not poisoning the next RPC.

The first timeout this exposed was a distinct payload-amplification bug. A
9.56 GB Codex transcript with repeated ~64 MB compaction records could still be
viewed through the bounded history path, but continuing it called
`thread/resume` without `excludeTurns`. App-server then tried to return the
entire thread before Supergit could call `turn/start`, remained busy after the
client deadline, and made the deadline look like the cause. Turn resumes now
request thread state without returning historical turns; paged transcript and
app-server history reads remain responsible for rendering history.

Session size is now surfaced without adding another cold-start transcript
scan. Agent discovery carries the file size from its existing `stat`; the exact
JSONL line count is requested only for an opened session, streamed through a
bounded 1 MiB buffer at global concurrency 1, coalesced per snapshot, and
incrementally scans appended bytes on later requests. This keeps unusually
large sessions visible in the header and dock without making every historical
session pay the line-count cost during `/api/repos` enrichment.

The same visibility-gated scan now computes exact Codex session pricing. The
former discovery shortcut sampled only 64 KiB from each end and treated the
latest cumulative token counter as the whole session; large turns could put
both `turn_context` model evidence outside those samples, while compaction
resets made the last cumulative counter undercount prior work. The exact scan
tracks the active model, prices positive `token_count` deltas, and falls back
to `last_token_usage` when a cumulative counter resets. Its state is cached by
file snapshot and only appended bytes are processed later. The line scanner
retains at most 512 KiB for a potentially relevant record, so giant compaction
or tool-output rows are counted without being accumulated or parsed. Live
session stats refresh once per completed turn, never once per output append.

On 2026-09-09, the still-running 2026-09-07 13:48 build provided a long-lived
control case for the later offscreen app-server gate. After about 46 hours its
WebKit content process held a 10.2 GiB physical footprint (17.5 GiB peak), used
roughly 115% CPU, and reported browser event-loop stalls up to 74.8 seconds.
The daemon remained responsive: `/api/debug/analyze` completed in 25 ms,
ordinary session cache hits were sub-millisecond, and route timings attributed
the apparent multi-second fetches almost entirely to time outside the server.
The page retained 65 session columns, 61 offscreen, including 19 live
app-server sources, and had received about 932,000 app-server events. A native
sample spent essentially the whole five-second window rebuilding WebKit author
style resolution and walking CSS animations while under memory pressure; VM
accounting attributed 6.7 GiB resident memory to WebKit's allocator rather than
the daemon or graphics surfaces. This build predates `bf6033ff`, so it still
performed visual app-server mutation work for hidden live columns. The capture
therefore confirms the mechanism that commit fixes: retain the cheap lifecycle
subscription, but route offscreen events through state-only handling until the
column is near the viewport. Do not use this old process to judge that fix; a
fresh build is required for validation.

The first state-only implementation had a lifecycle correctness regression:
it discarded the visual projection of every offscreen event and only
invalidated a four-turn `thread/read` key. Re-entering a column therefore
painted its stale message array before that asynchronous repair, and the
history merge could retain rows that the refreshed latest page no longer
contained. Offscreen panels now remember a cursor into the already-bounded,
shared event-stream history and replay that exact thread interval as one batch
before their transcript body becomes renderable. If the cursor has fallen out
of the bounded history, the body stays deferred until an authoritative latest
page is reconciled; older history and SSE events newer than the read survive,
but stale rows inside the refreshed range do not. Source changes clear both the
cursor and event-deduplication state so one panel lifecycle cannot contaminate
another thread.

A later lane-return regression had two independent causes. First, the session
body combined its own retained `IntersectionObserver` result with
`.row-offscreen` / `.col-offscreen` classes produced by two other observers.
Those classes exist only to disable decorative animations; callback ordering
could leave one stale and strand real content on its geometry-preserving
placeholder. The session observer is now the sole body-mount authority.
Second, a live app-server pane removed its entire last complete projection
while deferred offscreen events were replayed or an authoritative
`thread/read` was pending. A slow or failed reconciliation therefore appeared
as a wholly blank pane despite already having messages. Catch-up now updates
the retained projection in place; it never hides known content. Tests pin both
the stale-animation-class case and the live-catch-up case.

Replay Lab had a separate unbounded path: its read route prepared a projected
16 MiB transcript tail, then also called the legacy full-file parser to build
the `SessionView` override. Opening a 1.39 GB transcript drove the debug daemon
past 4 GB RSS and blocked unrelated startup discovery for 319 seconds; Vite's
`/api/session/stats` socket hang-up was collateral. Replay transcript rendering
now uses the same bounded tail parser as the production session surface. The
exact stats scan for that file remains bounded and completed in 0.47 seconds;
the replay read completed in 0.14 seconds after the fix.

The attempted startup optimization that routed a live Codex App pane to its
JSONL as soon as `transcriptSource` appeared was invalid. Message ownership is
mode-exclusive: a live `__codex_app__:*` visual pane uses app-server history
and events even when its transcript path is known; Stop/review rewrites the
pane to the transcript source, which is then owned only by the JSONL poller.
The transcript path remains usable as file metadata while live, but must never
select or mutate rendered messages. Delayed app-server history, SSE callbacks,
and frame-batched deltas all revalidate this ownership before applying. Future
startup work must reduce or schedule app-server cost without creating a hybrid
live/transcript renderer.

Live app-server updates also need a reader-position guard independent of tail
follow. The transcript already uses keyed Svelte rows and reuses unchanged item
references, but the active work subtree legitimately changes as tool and text
deltas arrive. A paused reader is now anchored to the deepest visible stable
row before that DOM update and restored to the same viewport offset afterward.
Anchor selection deliberately ignores a giant enclosing work row when a nested
step is visible; choosing the container made earlier scroll memory ineffective.

This investigation also found the data volume at 100% capacity (about 3 GiB
free) and repeated `ENOSPC` writes in daemon diagnostics. That is an independent
startup/reliability risk and requires freeing disk space; session code must not
silently reinterpret it as malformed transcript data.

### Visible terminal recovery after sleep (2026-10-22)

Visible terminal transport drops now reattach the existing PTY with exponential
backoff (1s to 30s), also retrying immediately on focus, online, or becoming
visible. Recovery resets the renderer before daemon backlog replay. Exit frames
and component teardown cancel retries; automatic recovery never spawns a second
PTY. Retry remains available while reconnecting. Scheduler behavior is covered
in `packages/ui/test/terminal-reconnect.test.ts`.

### Sleep/wake terminal cleanup (2026-10-24)

Windows standby at 03:41 local suspended the renderer and daemon after sockets
disconnected. A maintenance wake at 04:39 delivered overdue per-terminal grace
and orphan cleanup timers together: both paths killed the same 15 live PTYs,
about 0.8 seconds before the renderer reconnected. This was actual termination,
not a stale activity indicator. Windows Kernel-Power events corroborated the
standby/wake times in the workspace daemon log.

Both cleanup paths now use the same reconnect-aware timeout. While cleanup is
pending it checks once per second; a gap over five seconds (or a backwards clock
jump) restarts the full original grace period. Each callback detects the pause
itself, so timer delivery order on wake cannot bypass protection. Reconnection
cancels the timer, and uninterrupted abandonment still expires normally. The
tests simulate the observed 3,441-second pause, both 60-second/five-minute
deadlines, repeated standby, and reconnection 800 ms after wake. No timers run
for this protection while cleanup is not pending.

### Offscreen exited-terminal reconnect storm (2026-09-01)

A later production capture showed WebKit at 106–151% CPU, 3.1 GB RSS, and a
4.7 GB peak while the Bun daemon stayed near 1% CPU. Browser diagnostics
recorded an 80.3-second event-loop stall; ordinary fetches completed together
after the renderer resumed, so their 35–82 second browser timings were
collateral rather than daemon route latency. A native stack sample was almost
entirely a timer-triggered JavaScript microtask doing string parsing and
allocation.

The workspace log exposed the repeating unit: Baker's shell PTY had exited,
but its offscreen terminal-hold socket reopened every 1–2 seconds. Each attach
replayed about 14 KB, received the same `exit` frame, closed, and scheduled
another reconnect. The hold manager only interpreted `state` frames; it
treated the clean close after an `exit` frame as an unexpected transport drop.
Because every successful attach reset reconnect backoff, this loop stayed at
the minimum delay forever.

Terminal holds now treat an `exit` frame as terminal state: clear the intended
PTY id, cancel heartbeat/reconnect timers, surface cleared working/awaiting and
exit state to the owning component, and never reconnect that id. Transport
drops without an exit frame still reconnect, preserving the hold socket's
server-lifecycle contract. A behavior test covers exit-frame release followed
by close and timer delivery.

The terminal loop was not the whole renderer load. A second native sample,
captured after those reconnects stopped, was rooted in
`EventSource::parseEventStream` followed by Svelte microtasks, string creation,
and GC. Browser diagnostics showed 434 `fs-change-batch` `/api/repos` loads
with a roughly one-second p95. Although the daemon already recomputed and
patched just the changed worktree in its cached response, its SSE event sent
only the path, so the UI re-streamed all 37 repos and replaced broad dashboard
state for every successful watcher batch. During a sustained stream this
produced separate 80.3- and 76.8-second renderer event-loop stalls.

Successful `fs_change` events now carry the computed `WorktreeDetails`. The UI
immutably replaces only that worktree and its owning repo, preserving every
unrelated object identity; the existing batcher still advances per-worktree
invalidation keys and stale-summary subscriptions. Missing details (the
daemon's intentional recompute-failure boundary) or an unknown path retain the
full reload fallback. Patches are also scoped by daemon id so identical local
and remote paths cannot contaminate each other, and remote SSE uses the same
row-level update. Behavior tests cover identity preservation, fallback, and
daemon scoping.

The first rebuilt production run exposed a second-order problem hidden by the
original reload storm. A single top-level `repos` assignment is itself very
expensive with 73 persisted session columns: native samples again stayed
entirely inside the EventSource-triggered Svelte microtask, and one watcher
event blocked WebKit for 136 seconds. Periodic visible fetches write git
bookkeeping such as `FETCH_HEAD` even when the displayed worktree details are
unchanged, so sending those no-op rows still caused the large assignment every
30 seconds. The daemon now compares the prior and recomputed details and does
not broadcast semantic no-ops. The UI independently compares incoming detail
fields and returns an explicit `{ matched, changed }` result: an unknown row
keeps the correctness fallback, while a known duplicate does nothing and can
never be mistaken for a cache miss.

That rebuilt run also showed 45 exact `/api/session/stats` reads during the
first ten seconds. Unlike transcript polling and cached-summary reads, the
stats effect was not visibility-gated. Exact line-count reads now wait until
their existing `SessionView` is near the viewport; the component, geometry,
and visibility subscription remain mounted, and previously loaded values are
kept while offscreen.

The 2026-09-01 startup audit found one remaining avoidable request fanout. Seven
`GET /api/sessions/summarize` calls were cached-summary reads (generation is a
`POST`), but even cache reads are unexpected startup work. Background session
summaries are now an opt-in Sessions setting, default off; the same reactive
gate prevents cache reads and tears down the five-minute terminal generation
timer immediately when disabled. It also aborts an automatic generation stream
already in flight, which propagates cancellation to the daemon's Ollama fetch;
manual summary actions remain available. Startup `/api/image` traffic is the
expected browser loading of sticky-note attachment thumbnails; those images
retain native `loading="lazy"` and `decoding="async"` behavior.

A later live freeze was a separate app-server delta batching leak. WebContent
held about 119% CPU and 2.7 GB RSS while the daemon stayed near 5%; a five-second
native sample spent 3,588/3,728 main-thread samples under `EventSource` followed
by a Svelte microtask checkpoint. The app-server recording showed the trigger
directly: one thread delivered roughly 70 `item/agentMessage/delta` records in
one second. Text patches were already queued to one animation-frame update, but
every record first assigned the reactive `codexLiveLastActivityIso`, forcing a
component update after each SSE event and defeating the batch. Delta activity
now commits with the frame-batched message patch. Known nonvisual notifications
(`turn/diff/updated`, account rate limits, reasoning part boundaries, and file
patch-updated notices) no longer enter SessionView reactivity or the hub replay
buffer. Browser stall diagnostics now include per-method synchronous
`codex-event.sync.*` spans plus post-Svelte `codex-event.settle.*` spans, so a
remaining event/render bottleneck is attributable from `errors.jsonl` without
another native-symbol guess.

The follow-up freeze on 2026-09-02 exposed the command-output variant that the
first batching fix had not closed. WebContent reached 104% CPU and a 9.5 GB
physical footprint while the daemon remained idle. Over twenty minutes the
recording contained 4,623 `item/commandExecution/outputDelta` notifications;
three commands alone streamed about 1.0 MB, 416 KB, and 376 KB. The new settle
spans attributed a visible 29.5-second update to command output, while a native
sample again spent 3,760/3,762 main-thread samples in the EventSource listener's
Svelte microtask checkpoint, dominated by regex and string-rope work. The leak
had two parts: every output delta redundantly upserted the already-rendered tool
call before entering the patch batch, and the visual model retained unbounded
growing command output for recursive summary/nicifier passes. Existing tool-use
rows are now reused without a reactive write, adjacent deltas coalesce before
the frame flush, and live visual command output preserves a bounded head and
tail (128 KiB) while the full output remains in Codex's session data. The same
bound applies when the completed item snapshot replaces its streaming row.

PowerShell previews decode EncodedCommand's Base64/UTF-16LE payload for display
and retain that script through shell/SSH unwrapping. Recognized operations keep
their semantic summaries; other scripts use the language badge and code preview.
Malformed payloads stay raw. Preserve the original invocation in expanded input,
and do not discard PowerShell setup around an embedded runtime command.

The 2026-09-09 recurrence was another renderer-retention variant. WebContent
held about 49% CPU and 4.5 GB RSS while the daemon stayed near 5% CPU and
340 MB. Browser diagnostics counted 65 session columns (more than 60
offscreen), a 13k-element tree, sub-millisecond synchronous Codex event
handlers, but 1.5-second p95 Svelte settles and multi-second item-completion
settles. A long-lived active app-server thread dominated the recording.

Offscreen live columns correctly retained their app-server subscription, but
they still normalized and reassigned transcript messages for every event.
Offscreen events now update only lifecycle state (working, requests, errors,
queue draining), invalidate cached history, and leave transcript state alone;
returning to the viewport reloads the app-server turn page. This keeps the box
and subscription while gating the expensive normalization work. The existing
2,000-message setting remains solely a progressive history-loading ceiling; it
must not be reused to truncate live session state.

A fresh 2026-09-09 build confirmed that gate but exposed a separate steady-
state dock cost. With no new app-server events during a 12-second SSE capture,
WebContent still held roughly 35–40% CPU (briefly 92%) and 1.7 GB RSS. A native
five-second sample spent the active portion in `updateRendering`, layout, and
compositing-requirement traversal. The animation inventory explained the
trigger: about 30 status-badge pseudo-elements kept animating inside collapsed
dock labels, while 15 repo arrows ran `infinite` ten-second timelines despite
moving only during their first 0.8 seconds. Repo status retains its at-a-glance
motion: collapsed-label badge animations are de-promoted only while those
labels are invisible, and return for every badge when the dock expands. Arrows
keep the same two-bounces-per-ten-seconds cadence using a real 0.8-second finite
animation followed by 9.2 seconds with no active animation timeline. WebKit can
de-promote those layers during the still interval without changing the visible
signal. The historical ~932k/917k event counters in
older persisted diagnostics belong to the prior 46-hour control process; the
fresh process had only 38 visual-event settle batches when this capture was
taken, so those old totals must not be attributed to the current build.

### Renderer attribution diagnostics (2026-09-04)

The previous browser diagnostics had a blind spot between smooth rendering and
a single catastrophic event-loop stall: sustained 20–50 ms frames could make
the app feel continuously slow without ever crossing the two-second stall
threshold. The UI now samples `requestAnimationFrame` in bounded ten-second
windows and reports only after two consecutive pressured windows. A report
includes FPS, p50/p95/max frame time, slow-frame counts, visible/offscreen
session and worktree topology, animation counts, recent UI timing spans, and a
single confirmation-window mutation summary. The mutation observer is armed
only after the first bad window, disconnected after confirmation or when the
document is hidden, and reports aggregate counts rather than mutation payloads.
This keeps the measurement cost out of the normal rendering path.

Chromium 123+ Long Animation Frame entries add blocking, render-start,
style/layout-start, and script-count attribution. A direct probe of macOS's
system WKWebView on 2026-09-04 showed neither `long-animation-frame` nor
`longtask` in `PerformanceObserver.supportedEntryTypes`, so Treetop's primary
signal is the portable rAF sampler. Pressure reports record the actual supported
entry types and user agent so this assumption stays inspectable as WebKit
changes. Session batch polling separately times JSON decode and reactive
callback dispatch, so a slow cycle can be assigned to network/daemon work,
payload decoding, or downstream Svelte updates.

Every JSON API response now carries both standard `Server-Timing` and
`X-Supergit-Server-Ms`. Fetch diagnostics preserve daemon duration and the
remaining browser-observed duration (`outsideServerMs`) for slow requests and
for requests adjacent to a long task. Interpret a large `serverMs` as route or
serialization work; a small `serverMs` with a large outside remainder as
transport/browser scheduling or renderer starvation. This replaces the former
guess that a large wall-clock `fetch()` duration necessarily meant a slow API.

### Deferred levers (do only if Lever 1 isn't enough)

2. **Poll only visible columns** — register/unregister the poll via an
   IntersectionObserver so off-screen columns go quiet. Biggest extra win
   if the user keeps many columns scrolled out of view.
3. **Change-detect `/api/active-sends` per column** — if Lever 1's global
   ETag isn't sufficient, skip the `inflight` reassign when the sliced
   list is deep-equal to the previous one.
4. **Fix the forced reflow** — in the scroll-stick path read `scrollHeight`
   *before* the DOM write, or only when `shouldStick` actually changed, to
   drop the 109 forced layouts.

### Renderer CPU round 2: color-mix-in-keyframes style-recalc storm (DONE)

After Lever 1 the network/script storm was gone (165→17 req, 1601→51 ms
script, 758→7.5 ms microtasks) — but a second capture still showed the
renderer at **~28 % CPU** (the recording's own samples; the earlier 55 %
was the pre-Lever-1 snapshot) with **style recalc as the entire cost: 939
ms / 771 events, perfectly continuous at ~2/frame, ~1.9 ms each**, paint
≈ 0, script ≈ 0.

Cause: always-on `infinite` animations that **interpolate a `box-shadow`
value containing `color-mix(… var(--…) …)`**. WebKit re-resolves the
`color-mix(var())` every frame and bills it to **style recalculation**
(hence huge recalc, ~0 paint). Each awaiting session/column/dot running
one = 1 recalc/frame; it scales with how many agents sit "awaiting input."
(NOT a minification/bundling issue — recalc cost is runtime invalidation,
independent of how the CSS is compiled.)

Where `awaiting-input` comes from: the PTY emits `{type:"state",
awaitingInput:true}` when an agent is parked at its prompt →
`SessionView.svelte:1515` (terminal column), `NewSessionCol.svelte:249`
(new column), and per-session **dock dots** (`dot-awaiting` →
`dot-awaiting-urgent`). So the cost tracks "how many agents are done and
waiting on you."

Fix — make the pulses **composited**: animate `opacity` (and `transform`)
instead of an interpolated `color-mix` box-shadow. The glow colour is
resolved **once** into a static value; opacity/transform run on the
compositor with no per-frame recalc.
- `.session.awaiting-input` / `.new-session-col.awaiting-input`: glow moved
  to an `::after` (inset, since both are `overflow:hidden`) whose opacity
  pulses.
- dock `dot-awaiting`/`-urgent`: keep the composited `transform: scale`,
  move the halo to an `::after` static ring with opacity pulse.
- `warm-glow` (single conditional button): `color-mix` hoisted into static
  `--warm-glow-*` custom props so the keyframe stops re-resolving it.
- `status-badge-ahead-blink` left as-is — animates `background` between two
  *solid* colours (no `color-mix`), its `::before`/`::after` are taken by
  edge-streaks, and it's a conditional opt-in badge; low value, would need a
  restructure. Recorded here if it ever shows up in a capture.

## Renderer CPU round 3: the layer-tree bloat — an invisible dock spinner (2026-06-06)

**Symptom.** Dashboard pinned the renderer (fans audible). A trace showed the
main thread ~99% busy with **Layerize at 54%** (the compositor rebuilding its
layer tree ~once per frame, ~17 ms each). Paint was only ~5% and there was no
layout shift — Chrome's paint-flashing lit up *only* the dirty-changes wiggle,
which was a red herring.

### New tooling built for this (keep it)

- **`DebugPanel.svelte` + `anim-debug.ts`** — an **F8** overlay that kills CSS
  animation groups live (sets `animation: none` via `html.dbg-<id>` classes, so
  the layer *de-promotes* — `paused` wouldn't). Lets you A/B which animation
  owns the Layerize cost without a rebuild. Each toggle emits trace markers:
  `performance.mark` (Timings track), `performance.measure` (a labelled BAR over
  the disabled window), and `console.timeStamp` (a line across all tracks).
- **Marker-correlation script** — parse the trace, segment by `dbg: disabled
  [...]` marks, and table Layerize% per state. The bun one-offs used live under
  the session tmp dir; the recipe at the bottom of this file still applies.

### Root cause — layer COUNT, not any single animation

The `.dock-dot-spinner` carried `animation: dock-spin … infinite` on the **bare
selector**, running unconditionally even though the spinner sits at `opacity:0`
on idle dots (the comment rationalised it as "already moving when it becomes
visible"). An always-running transform animation **auto-promotes its element to
a compositor layer** (web.dev animations guide; no `will-change` needed). Every
dock dot contains a spinner, so **every idle session dot was its own layer** —
dozens of them — and each `Layerize` had to walk that whole bloated tree.

**The markers initially misled us.** In the bloated-tree trace, disabling the
`working-pill` glow dropped Layerize 54%→30%, so it *looked* like the culprit.
It wasn't: the working pill was merely *triggering* full-tree relayerizes, and
the tree was huge because of the idle spinners. Lesson: a single-group marker
delta is only trustworthy once the tree size is controlled — always check the
**all-off baseline** and watch whether `UpdateLayer` count vs `Layerize` cost
*decouple* (they did: UpdateLayer stayed ~800/s while Layerize cost cratered →
the tree shrank).

### Fix (done)

Gate the spin on the working state — `animation: dock-spin` moved from
`.dock-dot-spinner` onto `.dock-dot.dot-working .dock-dot-spinner`
(`SessionDock.svelte`). Idle dots de-promote. Guarded by
`packages/ui/test/dock-spinner.test.ts`.

**Result (same workload, before → after rebuild):**

| | before | after |
|---|--:|--:|
| main-thread busy | ~99% | **42%** |
| Layerize | 54% | **5%** |
| top cost | Layerize (compositing) | **JavaScript** (v8/microtasks ~36%) |

The compositing bottleneck is gone; the new ceiling is JS (reactivity /
session-poll — see the round-1/2 notes above).

### The DirtyGlyph detour (resolved: kept SMIL)

Chasing the paint-flashing red herring, we first replaced DirtyGlyph's SMIL
`d`-morph with a composited `translateX` scroll of a static wave. It worked but
changed the motion (travel vs rock) and wasn't where the cost was. Once the
spinner fix shrank the tree, the morph's marginal cost is just a little Paint
that scales with the number of *visible dirty sessions* — affordable for normal
counts — so we **reverted to the SMIL rock** (the preferred look, cross-engine).
The composited alternative: a static multi-period wave path (4× `GIT_DIRTY`
periods from x=-2) translated by exactly one 8u period for a seamless loop —
revive it only if you routinely have dozens of dirty repos on screen and Paint
climbs.

### Open / deferred

- [ ] **`working-pill` composited glow** — now ~3 points (was an artefact of the
      bloated tree). Deferred; revisit only if a trace captured during heavy
      *multi-agent working* shows it spiking. The doc records a failed
      rotating-conic attempt — use an opacity-pulse glow, not a rotating one.
- [ ] **Long tail of always-on dock animations** (arrows bounce, unread/awaiting
      pulses, sleep `zZZ`) — each auto-promotes while running; individually
      small now, collectively the 5%→2% residual. Cap by visibility/row count if
      the JS-side work is ever cleared and this becomes the ceiling.

## Renderer update audit and visual DOM-write probe (2026-09-06)

A fresh native build showed two separate costs. Cold `/api/repos` enrichment
took 1.79s (1.73s in `asset-explorer`), while the settled WebContent process
still used roughly 30–48% CPU. The renderer-pressure confirmation window saw
only 11 DOM mutation records, and session-poll decode/dispatch stayed in the
low single-digit milliseconds. A native WebKit sample instead remained in
layout/compositor-tree traversal. This rules out a sustained whole-transcript
Svelte/DOM rebuild as the cause of that particular steady-state load; it does
not rule out intermittent mutation bursts.

The F8 renderer panel now has an opt-in **Flash DOM updates** probe for those
bursts. It observes concrete child/text/selected-attribute writes, flashes the
nearest visible session/worktree/dock/note/terminal region, shows one-second
ranked hotspots, and reports FPS plus p95 frame time. It still counts offscreen
writes but does not animate offscreen boxes, caps flashes per frame, ignores its
own panel, and tears every observer/timer/rAF down when disabled or closed.
This is intentionally described as DOM-write visualization rather than paint
flashing: page JavaScript cannot read WebKit's actual paint invalidation
rectangles. Browser DevTools paint/layer overlays or native traces remain the
authority for compositor-only work.

A later busy sample (three concurrently working app-server sessions) made the
split clearer: synchronous Codex event handling stayed below 1ms p95, while the
post-Svelte settle span rose to 647ms p95 and WebContent held roughly 30–50%
CPU over a 13k-element tree. Native `sample` stacks were dominated by
`updateRendering`, `layoutIfNeeded`, compositing requirements, and transform
animation extent. Disabling every CSS animation reduced WebContent CPU by about
18%, but none of the existing named F8 groups reproduced that reduction. The
renderer-pressure snapshot therefore now includes a grouped animation inventory
(animation name, concrete target, pseudo-element, state, count); the next busy
build can identify the previously anonymous 67-animation set directly instead
of guessing from source selectors. Animations are contributory here, not the
whole cost, so do not treat the all-off delta as a complete fix.

## Deep transcript stepping and history prefetch (2026-09-09)

Replay Lab exposed a shared transcript scaling bug: advancing the supplied
session from step 3000 to 3001 took about 554ms, versus 25ms at step 5. A CPU
profile showed that parsing was not the bottleneck. `VisualTranscript` was
re-running command tokenization for immutable historical tool blocks while
recomputing work overviews and media metadata. Weak caches in the reusable
nicifier helpers now retain previews, inline-script metadata, remote hosts, and
media derivations for the lifetime of their immutable block objects. The same
browser check is now about 56ms at step 3000 versus 24ms at step 5. A second
check on a 165MB transcript measured 59ms at step 10000 versus 19ms at step 5;
the remaining difference includes roughly 25ms of browser layout.

Command rows identify the package runner separately from the language of a
script. Package manager names in test previews agree with the runner badge.
A package script owns its arguments, so they do not count as a runtime or
source preview. Separately invoked code in the same shell chain still does.

Command previews omit leading file creation masks followed by other work.
Standalone mask queries and changes get explicit labels. Export-only
segments retain their ENV details without adding a blank command summary.

Codex Computer Use rows retain the MCP tool namespace in both app-server
and JSONL history. The nicifier extracts literal action targets from bounded
JavaScript and caches the preview alongside other tool previews. Typed and
pasted values stay in the expandable tool details.

Standalone Codex browser completion commentary uses a titled status marker.
It renders between action groups and does not create an assistant response
or complete the turn. Saved and live messages share the same decoder.
Known Git directives use the same event path and keep their original position
in the surrounding reply. Fenced examples remain literal text.
Streaming keeps partial directive lines out of the visible reply while retaining
raw deltas for reconciliation. Draft contents remain literal. Copying a badge
with surrounding Markdown includes its displayed label in that position.

Functions tool summaries project literal arguments from recorded helper
definitions without running JavaScript. Live call snapshots preserve the
summary assigned at start. The Codex tail loader reads earlier definitions
only when the tail references stored values and the complete preceding prefix
fits in the lookback budget. Prefix priming reads tool calls without replaying
prior messages or results.

Unresolved Functions helpers have a JavaScript preview with their recorded
helper name. The expanded batch reuses the work overview's cached invocations
and retains unresolved helper calls alongside resolved ones. Bounded file
read summaries preserve the source path and visible line, byte, or column
limits.

Older-history paging now starts within 2.5 viewports of the top (with a 600px
minimum lead) and shows a geometry-preserving loading skeleton while a backing
request is outstanding. The single shared session scroll controller publishes
the existing tail-follow state and marker, keeps a paused reader anchored while
new steps arrive, and resumes tail following only when the reader returns to
the end.

Fast replay exposed a turn-boundary race in that controller: replacing the
open live-work row with its completed summary can clamp `scrollTop` and emit a
browser scroll event before the next turn settles. That geometry event was
mistaken for reader intent, so one update followed and every later update ran
offscreen. Tail updates now keep a short settling epoch; scroll events produced
inside it cannot pause following, while explicit upward wheel input still does.
The shared controller test models the clamp between scheduling and render, and
the 100-steps/s browser repro remains at zero tail distance across turns.

A 24.95MB Fastvid/Astra transcript exposed a second source of synthetic scroll
events: decoded inline images changed the transcript's `scrollHeight` after the
tail key had settled. Chrome's scroll anchoring moved `scrollTop` and emitted a
scroll event 21–22px from the new tail; the controller treated it as reader
intent and stayed detached. Reader detachment now requires an input signal
(upward wheel or an active pointer gesture). Passive layout scrolls preserve
the armed follow intent, including an extra settling write when geometry changes
between the final tail write and pending-state cleanup.

A later app-server streaming regression came from queued tail corrections, not
lost follow state. Every delta scheduled the normal post-render plus settling
write, but a newer delta did not invalidate the older callbacks. A burst could
therefore keep applying stale correction passes across later frames while the
live work body changed underneath them. Tail scheduling now treats the newest
tail key as the sole owner of both correction phases; superseded callbacks are
no-ops. This keeps the existing two-phase late-layout protection while reducing
a three-delta burst from six scroll writes to two.

Replay Lab's transcript and turn analysis now synchronize through the shared
`SessionView` scroll controller using absolute normalized-message turn indexes.
The viewport's semantic center drives the analysis map; scrolling the map asks
`SessionView` to widen its existing history window before centering that turn.
The callback is opt-in, so ordinary sessions do not acquire analysis-map layout
reads. The tail marker is also the real reattachment control: its hit target
remains available while detached, reveals on hover or keyboard focus, and jumps
the shared transcript scroller back to its live tail. Analysis rows navigate
through that same controller; exact analysis-map edges map to exact transcript
edges, while interior rows retain semantic turn-centered navigation.

The follow handle had a separate end-position regression (2026-10-07): its
forced correction still applied the live-work top alignment, which could leave
a compact transcript 168px above its real bottom. Both handles now request an
exact end jump. That bottom-follow choice stays armed across later output until
the reader pauses or the session resets; automatic live-work alignment remains
the default for other follow requests. A Chromium regression clicks the real
handle with an overflowing live-work body and checks both scroll endpoints to
within 1px, then verifies that later output is still followed. Controller tests
also cover a response growing beyond the near-end threshold and upward reader
input detaching again.

Live app-server history failures were a separate blank-pane path from the
visibility/render lifecycle bugs. `SessionView` permanently remembered a
failed history key, so a transient timeout or socket failure could leave an
empty synthetic session with no further read attempt. History failures now
retain any already-rendered messages, retry with capped exponential backoff
while preserving app-server ownership, and show an explicit Retry state when
the pane has no history to display. Failed older-page reads keep that history
visible and add a compact Retry warning instead of failing silently. An
active-writer conflict uses a slower retry cadence; it does not fall back to
the transcript renderer.

A 2026-09-18 FastVid trace exposed a distinct live-projection loss at turn
completion. The app-server had recorded the complete final `agentMessage` and
returned it from thread history, while the visible lane ended at an earlier
commentary item. Ordinary completed `agentMessage` snapshots were ignored, so
the lane depended on receiving every preceding text delta. Completed snapshots
now pass through the same canonical item normalizer as app-server history, and
the lane invalidates and reloads authoritative app-server history after every
completed turn and after an SSE reconnect. An invalidation generation prevents
an older in-flight history response from marking that reconciliation complete.
This remains entirely inside the app-server source path; transcript data is not
used to repair a live lane.

The same FastVid-style offscreen gate exposed a second loss mode in a 2026-09-18
FHIR deployment turn: the shared replay ring retained 1,000 events, while one
turn produced thousands. State-only delivery had kept lifecycle flags but
discarded completed item snapshots and all 39 per-request usage checkpoints;
returning to the lane could therefore show only the final request's `$0.07`
instead of the round's `$4.52`. Offscreen panes now retain canonical
`item/started`, `item/completed`, warning/error, and token-usage state while
still deferring high-frequency deltas. Completed item IDs suppress only replayed
deltas for that same item, so parallel tools cannot advance one another's
cursor. Resume-only last-request usage is not priced unless this surface saw
the owning turn start. Paged app-server history also assigns the turn's real
completion timestamp to its final normalized row, restoring the same elapsed
round layout after reload; accounting-only checkpoints no longer inflate the
visible step count. These repairs remain app-server-owned and do not consult
the JSONL transcript.

The 1,000-event ring was itself the wrong memory boundary. It mixed every
thread on a daemon, so traffic in one lane could evict another lane's pending
interval, and event count bore little relation to retained size. Transient SSE
replay is now isolated per thread and covers the active turn up to a 128 MiB
serialized-data safety budget. A completed turn is pruned only after its
canonical completion has been delivered to every subscriber; durable/paged
app-server history remains the source for later remounts. The emergency byte
eviction uses an advancing queue cursor so a large stream cannot turn the
memory guard into repeated O(n) array shifts.

A 2026-09-29 FastVid trace showed that the per-thread ring still retained the
wrong lifetime and representation. The daemon answered the relevant thread
read in 47 ms, while the browser spent 67 seconds outside the server, recorded
event-loop stalls up to 234 seconds, and the WebKit content process reached a
16.3 GiB physical footprint. A native sample was almost entirely inside the
shared EventSource callback and its microtask checkpoint. The stream had
retained one parsed object per token delta for every active turn on the daemon
once any surface had opened the shared stream; mounting another surface
synchronously replayed that whole active-turn backlog
even though durable app-server history is the remount source. The shared hub
now retains no historical event objects and never replays pre-subscription
traffic. It coalesces adjacent deltas for the same item into frame-sized ordered
deliveries, flushing them before every immediate snapshot. An already-mounted
offscreen pane owns its exact missed interval locally, where adjacent deltas
are stored in bounded 64 KiB chunks and replayed before its body becomes live;
overflow still falls back to authoritative thread history. This keeps the
cheap subscription and exact visible projection while removing both the raw
callback storm and the unbounded parsed-object multiplier.

That renderer-side repair was necessary but did not remove the EventSource
boundary itself: the daemon still emitted one SSE frame per app-server event,
including its synchronous 300-event subscription replay. Retained recordings
contain turns with 27,314 and 22,932 delta frames, so WebKit still had to run
one callback and one `JSON.parse` for every fragment before the renderer could
coalesce them. The daemon now transports adjacent canonical events in ordered
batches of at most 256, flushed within 16 ms; it does not interpret, merge, or
drop the events. The browser accepts both the batched envelope and the legacy
single-event envelope, then applies the existing visual-delta compactor. A
30,000-event boundary test verifies exact reconstructed text, exact event
ordering across transport batches, and fewer than ten visual deliveries.

Streamed tool output stays attached to its command by tool-use ID regardless
of delivery time. An adjacent matching command completion updates the same
row, so an open read preview can transition from partial to final output. A
delayed completion still has a timeline entry when other activity intervenes.

Queued user rows exposed one more offscreen reconciliation ordering bug. Their
optimistic send-time anchor could precede a prior turn's final reply when that
reply arrived later through authoritative app-server history, producing
queued user -> prior reply -> new-turn reply after remount. The explicit anchor
is only a pre-acceptance fallback. Once `turn/start` returns, its authoritative
turn ID is attached to the local row, and normalized live rows retain the turn
ID from their app-server event. The overlay is placed immediately before the
first canonical item in its own turn, without comparing timestamps, sorting
history, or consulting transcript data. It still disappears when the matching
canonical app-server `userMessage` arrives through thread history.

A 2026-10-01 FastVid turn exposed the same race before app-server had returned
the new turn ID: a normal optimistic send still honored its incidental tail-row
anchor, so completion reconciliation could place the prior final reply after
the new request and make that reply disappear into the new live work group.
Only steering is position-bearing inside an existing turn. A normal send now
stays after the complete current projection until its canonical user item or
turn ID arrives.

The same trace exposed a paused-reader race in scroll correction. Every live
update captured a semantic row anchor, but a later wheel/scrollbar gesture while
already paused did not invalidate the scheduled correction because the pause
boolean had not changed. Those stale corrections fought an ongoing gesture,
producing flicker and repeated jumps toward the old position. Explicit wheel
and pointer-drag scrolling now advances the anchor epoch even while already
paused. A bare `scroll` event deliberately does not: streamed layout, browser
clamping, and native scroll anchoring can emit it without reader input, and the
semantic-row correction must still run in that case.

The regression suite now also mounts the production `SessionView` in real
Chromium against a test app-server boundary (HTTP thread history, SSE
completion event, and turn POST). It checks both contracts together: a paused
reader remains on the same part of the transcript across completion layout,
and a late prior-turn reply remains before an optimistic next request while
tail-follow stays active. This browser test runs as part of the normal
repository `bun test` discovery, rather than living as a manual Replay Lab
check.

App-server history and live events now project successful turn completion
with the same per-turn marker. The final reply after steering becomes a
standalone message as soon as its own turn completes, even when another
turn keeps the thread active.

If a reader has scrolled away from the live work timeline's tail, keep the
same bounded timeline mounted when that turn completes. The outer scroll
controller carries the nested pause across that transition and anchors
against rows visible through the nested scrollport. The WebKit lifecycle
suite checks the visible reply and the position of the reader's paragraph
across completion.

A 2026-10-07 question-popup review found that `AsyncQuestionCard` inherited
16px body and option text and introduced oversized padding, rounded tiles,
and a circled uppercase heading beside the compact composer panels. It now
uses their existing typography, small radius, spacing, and action-button
treatment; the question pane shares the goal/plan pane width. The amber accent
remains, while the decorative question circles are removed from the card,
request heading, and composer badge. The browser lifecycle test compares
rendered question typography, panel geometry, and control radii with the
existing goal panel so this mismatch cannot silently return.

Question answers now remain drafts until explicit submission. Both structured
app-server requests and transcript questions support option selection and custom
text, including free-text-only and secret inputs. Pending transcript answers
are sent together in one message; structured requests retain the per-question
answer map. In-flight guards prevent duplicate submissions, failures preserve
all drafts in the question panel, and late responses cannot clear a different
session. Only submitted fields are disabled during acknowledgment; newly
arrived questions remain editable. Question forms use the neutral composer shell without nested colored
frames; inline drafts and composer drafts share the same values.

Session settings open from the model pill in a native modal above the lane
chrome. The picker uses the available space above or below the pill and
keeps its Apply row visible. Backdrop dismissal requires a press and click
outside the dialog. Apply writes only edited settings so live metadata can
refresh untouched selections. The session view and composer stay mounted,
and app-server turns read the updated settings when sent.
Ordinary terminal remounts reattach to the existing PTY. An explicit CLI
settings change uses Restart terminal. It keeps existing settings if Stop
fails, waits for process exit after a successful Stop, then clears the old
attachment and resumes the same conversation with the edited launch flags.
The Codex pill uses the explicit launch model until the transcript reports a
model change. The picker blocks restart during an active turn or pending
prompt. App-server settings still apply to the next turn without a restart.

A 2026-09-23 FHIR session exposed the complementary failure after acceptance:
the live normalizer handled `agentMessage` item snapshots but discarded the
app-server's canonical `userMessage` snapshots. When the optimistic row was
removed, reconciliation preserved the response-first live projection and
appended the newly visible history user row after it. Live user items now pass
through the same canonical item normalizer as history, and reconciliation uses
history only for canonical app-server item order while retaining live-only
usage and warning rows at their neighboring item boundary. This is still one
app-server projection; transcript data is neither merged nor consulted.

A 2026-10-02 recurrence found two remaining replacement paths. A canonical
user snapshot can arrive after another item from its newly accepted turn; a
plain append then removes the correctly placed optimistic row and briefly
renders response -> request. Matching new-turn user snapshots are now inserted
before the first already-observed item carrying that authoritative turn ID.
Separately, optimistic reconciliation used to match equal user text anywhere
in the session, so a new short reply such as "yes" could be mistaken for an
older turn and disappear. Content matches are now bounded to rows after the
send-time anchor and reject conflicting turn IDs. The browser lifecycle test
covers the response-first/canonical-user-second delivery order; a focused
projection test covers repeated user text across turns.

A 2026-10-11 steering and queue lifecycle audit found that optimistic rows
were still reconciled by content without one-to-one ownership. Repeated equal
steers could therefore acknowledge each other, while a late canonical steer
could move behind already-rendered output and conceal that output. Optimistic
rows now match canonical app-server user items one-to-one after their stable
message anchor, and canonical acknowledgements replace the row at its visible
position. Turn lifecycle events also outrank late HTTP start responses, so a
completed turn cannot be reopened and block the next queued request. Source
epochs prevent delayed responses from mutating a reused SessionView after an
A -> B -> A switch. Queue ownership is synchronously restored on every source
change; queued work from A can no longer be submitted to B. Browser coverage
asserts exact visible request/response order through fast completion, delayed
acknowledgements and failures, queue promotion, source switches, and offscreen
remounts. Transcript messages remain outside this app-server projection.

A later adversarial audit found three remaining parity failures. A disjoint
latest app-server page could place previously observed older live rows after
the new page; unmatched rows older than the page now stay before it. A steer
seen live before its history page could be classified as ordinary input and
keep that identity forever; canonical app-server history now corrects its
intent and turn identity without replacing richer live content. Finally, the
stable visual-item cache compared only a subset of block fields, so media,
stream completion, subagent results, file edits, and compaction details could
change underneath an obsolete rendered row. Cache reuse now compares every
immutable block field shallowly, conservatively refreshing replaced nested
metadata without serializing large tool or media payloads.

A 2026-10-14 browser reproduction exposed steering being hidden by action-group
collapse: the user bubble belonged to the prior tool group, which closed when
the next tool event opened another group. Shared work-detail grouping now gives
user messages their own non-collapsible group alongside agent responses. The
real SessionView lifecycle test verifies the exchange remains visible through
optimistic send, canonical acknowledgement, agent output, and subsequent tools.

The 2026-10-14 audit of `01a12190-a469-7f31-9321-ea1b160082f0`
found inter-agent deliveries falling back to human messages when bounded-tail
parsing lacked session metadata. Shared normalization now emits subagent activity
independently of that header, using the sender rather than the recipient task
name; live input envelopes use the same conversion. All 350 recorded deliveries
were verified to produce no human-message boundaries, including the daemon tail.
Usage checkpoints now charge cumulative progression instead of repeatedly charging
the last request. New `token_usage_record` rows are authoritative when present;
legacy snapshots still update context size but do not bill the same work again.
The final root round records 1,665,520 fresh-input-plus-output tokens. Its three
active children separately record 3,467,542 in that time range (5,133,062 combined).
Goal-budget notices include child work and have their own goal start/end boundary;
they are not the root round's token counter. Live and transcript remain separate
sources, sharing conversion/accounting functions rather than merging their data.
Round summaries now label their token count as "this agent"; token and cost
tooltips explicitly exclude subagent usage. Expanded rounds distinguish fresh,
cached, output, and reasoning tokens (reasoning is included in output), and rounds
with subagents explain the separate accounting and goal-budget scope. This does
not invent a combined total from whole child sessions: reused children may span
several parent rounds. The SessionView browser test covers live usage, unrelated
child traffic, and completion while preserving the scoped round count.

An Astra follow-up review found that app-server agent deliveries still polluted
the human-message identity set even after their visible role changed; the next
human input could therefore become phantom steering. History/live now register
only normalized human rows. Usage decoding is shared too: explicit zero counters
retain a reset baseline, and a handled thread checkpoint cannot fall through to
a legacy alias and charge the last request again. Plain-text delivery envelopes
retain the same parent relationship as structured records, and response-usage
rows are recognized when identifying a bounded recording. The supplied session's
4,314 response records sum to 16,806,683 fresh-input-plus-output tokens, exactly
matching shared normalization; its final round remains 1,665,520. Round breakdowns
also expose cache writes as part of fresh input and reasoning as part of output,
without adding either subset twice. Parent relationship labels stay neutral when
the recorded metadata does not establish message direction.

A second Astra pass reproduced a history-to-live accounting handoff bug: parsed
history checkpoints lived in a temporary context, so the next live notification
could bill already observed work. History now seeds an uninitialized live usage
baseline without rewinding a baseline already advanced by live events or newer
pages. The full-file stats scanner also still used an independent legacy-only
pricing parser. It now shares `codexUsageForTranscriptRecord` with transcript
normalization, preserving cached append state, authoritative response records,
zero-counter resets, and `thread_settings_applied` model switches. A fixed-size
snapshot of the growing source matched all 4,331 response records exactly:
648,588,086 reported tokens, 16,890,550 fresh-input-plus-output tokens. Two actual
forked-child files also matched; no inherited-usage change was justified by those
records. Parent `NEW_TASK` payloads now populate input metadata, not output;
encrypted-task notices remain explicitly notices, and known input is never
fabricated as a result via the display-text fallback. Browser coverage opens the
actual parent-delivery card and verifies an Input-only section.

The third Astra pass constrained inter-agent envelope recognition to a leading
header and read sender/task metadata only before `Payload:`. Human requests
quoting a notification therefore keep their human role. Subagent roster metadata
now prefers later resolved model/effort settings, and paired activity completion
and results beat pending spawn defaults; historical rounds remain unchanged.

The same pass reproduced usage double-counting across item snapshots, standalone
thread checkpoints, and canonical history reconciliation. Usage-only app-server
rows now retain recorded cumulative bucket ranges. Stable item IDs align
page-local reset epochs; only evidenced canonical coverage is subtracted, leaving
partial/uncovered and later-reset work intact. Unanchored ranges cannot erase
observed work on numeric coincidence. This does not drop visible messages or mix
transcript data into the live source. A real SessionView lifecycle case previously
changed 150 tokens to 200 at completion; it now remains at 150. A truncated reset
page also retains the separate model buckets (100 before reset, 200 after).
Coverage is indexed by turn/epoch and merged before overlap lookup, avoiding a
full canonical-message scan for every live usage row. A Bun helper-only smoke
with 2,000 canonical and 2,001 live rows took 2.72 ms with exact retained totals;
this is not an end-to-end renderer timing. The fixed-size 132,664,288-byte source
snapshot retained all 351 deliveries as agent activity and matched authoritative
fresh-input-plus-output usage exactly at 17,018,449.

The fourth Astra pass found that a newer canonical usage item could update the
display without advancing its live baseline/owned item amount. A subsequent
checkpoint rebilled covered work (history 100 -> refreshed 200 -> live 250 showed
350). History adoption now uses the same stable-item epoch anchors as merge,
advancing only aligned current-epoch cumulative vectors that do not rewind any
bucket. Older pages, intervening live work, and pre-reset matches remain protected.
A SessionView lifecycle test found a second caller bug: completion removed the
observed-start identity, discarding valid final usage arriving afterward. Observed
starts now live until the source changes; active-turn state remains separate.
The browser case now renders 100 -> 200 -> 250, including the late final update.

The whole-message envelope classifier also accepts multipart input through one
shared path, preserving whitespace-only/character-sized text parts and attached
images. Multipart and image-bearing agent deliveries no longer create human
round/steering boundaries; separately-parted human quotations stay human. Finally,
unknown child metadata/wait results no longer overwrite known completed/failed
roster state. Explicit running still reactivates the child. Browser coverage
checks a late timeout cannot resurrect a completed badge, and an explicit restart
does bring it back. No transcript/app-server data was mixed by these corrections.

The related lifecycle audit reproduced a stale pane on return from offscreen:
buffered deltas reached session.messages, but synchronous catch-up inside the
visibility reactive statement ran after the derived-message pipeline. Svelte's
legacy dependency graph did not propagate that indirect write in the same flush.
Catch-up now runs in a guarded microtask after the visibility flush. A real
SessionView test overlaps a delayed app-server history refresh with an offscreen
new turn and streaming delta, then verifies the returned pane shows that delta.
The history response and transcript data remain separate sources.

The same audit measured repeated work-summary computation for unchanged clocks.
Shared immutable work items, display entries, detail groups, and content summaries
now retain their projections across ticks; timing and token rates recompute, and
new entries or pricing/model snapshots invalidate content. A Bun comparison using
the same 500 command entries and 20 clock updates measured 11.65 ms/update before
and 0.08 ms/update after. This measures summary CPU only, not total browser frame
time. Running native diagnostics before the change showed event ingestion mostly
0–3 ms but rendering settle p95 around 100–400 ms, with maxima over one second.

A 2026-10-11 subagent audit found that the composer roster was incorrectly
derived from the virtual render window. Spawn prompts, model metadata, and even
the child itself therefore disappeared once the originating row moved outside
the mounted tail. The roster now incrementally projects collaboration rows from
the complete loaded session while the expensive transcript DOM remains
virtualized; unchanged ordinary streaming rows preserve the prior projection
by immutable message identity. Parent-task metadata passed while opening a
child is source-tagged navigation context, not a fabricated history row, so
app-server and transcript data remain isolated. A live child can open from its
authoritative app-server ID before a transcript file exists, while transcript
navigation still requires a resolved file.

The live session header had a separate source-ownership bug: synthetic
app-server session shells assigned `Date.now()` as their start, so a reset or
reactive recreation made an old thread say "started just now" and could move
that value while events streamed. Live sessions now take their immutable start
from app-server `thread.createdAt`; turn timestamps and transcript metadata are
not substitutes. The header's three compact metadata rows are also explicitly
non-wrapping so changing counters cannot create a fourth row or alter lane
geometry.

The cumulative artifact map consumes the same normalized visual-work entries
as the per-turn artifact view. Full-history extraction is opt-in while a map is
open, completed work is cached by immutable item identity, and each session
publishes into a dedicated store so artifact updates do not wake the app root.
Closing the map releases that store and restores the normal bounded transcript
work; the regular session renderer and its geometry remain mounted throughout.

### Cumulative artifact-map scaling (2026-09-11)

Git fetch/pull/push ref arguments now carry a shared nicifier `git-ref` part
instead of a filesystem-path part. Artifact extraction retains them as Git
artifacts in the same map; the sparse tree renders one source → destination
row with the existing Git icon, not slash-separated folders or file links.
The tooltip retains the operation, remote and raw refspec (including force
and exclusion markers). Actual file commands reading paths under `refs/`
remain filesystem artifacts; there is no path-prefix blacklist.

The follow-up target audit streamed 59 Codex/Claude session files (128,573
rows, 22,035 tool invocations) from the October 12–15 Codex folders and recent
Baker/FHIR Claude sessions. It confirmed stream sinks as preview paths (30
`/dev/null` occurrences), unresolved shell expressions presented as filenames,
Git identities/config values treated as files, and PHP `->post` inside heredoc
stdin misread as shell output redirection. Shared target classification now
keeps streams out of file artifacts, retains unresolved expressions as symbolic
entries without local-file links, and separates URLs from filesystem paths.
Git diff separators preserve actual file arguments, including paths under
`refs/`; explicit revisions remain Git artifacts. Shell redirection extraction
uses the existing heredoc ranges to avoid interpreting input code as shell
syntax. Real content sources such as `/proc/self/status`, `/dev/shm` files and
ordinary `dev/` directories remain represented.

Command previews normalize consecutive environment wrappers before selecting a
runtime summary, including an `env` invocation after shell assignments. The
ENV popover retains unset operations, Python script previews recognize the
interpreter's first file argument without relying on a filename suffix, and
each command segment can use the existing pipeline summaries.

Environment-only commands keep their own shell boundaries. Python preview,
test, and inline-code labels use the same interpreter mode, so arguments
belonging to a script or module are preserved. Search previews distinguish
file enumeration and fallback commands from text search and redirected
output, including inside a larger command chain.

Detected-link interactions share destination resolution for hover hints, primary
anchor navigation, and Open Link / Copy Link context actions. File destinations
resolve against the session directory and keep the owning daemon, including
Windows drive and UNC paths. Delegated hover/focus handlers avoid rescanning
streamed transcript DOM; existing path buttons retain their click behavior.
URL preview resources render as anchors while symbolic targets remain text.
Raw file targets use separate metadata from Markdown hrefs so URL punctuation
and percent sequences in filenames remain intact. Sanitized file anchors retain
keyboard activation without broadening allowed URL schemes. Context menus own
keyboard focus, reveal overflowed actions internally, and leave transcript
scroll position alone. Link handlers survive a cancelled reload; hot-module
replacement owns their explicit teardown. Click and context-menu opening share
HTTP-error fallback behavior while filesystem targets never fall back to browser
navigation. File links keep line and column references for copying and editor
navigation. Ordinary opens use the system file association. If its handler
supports positions, line links jump there on the first click. A preferred
editor for local file locations overrides that choice, and the context menu
offers the owning daemon's installed editors with position support. Argument formats live
with the existing editor definitions. File-manager commands receive the path
separately. Finder and Explorer can reveal the file, with a containing-folder
fallback for Finder and a containing-folder open on Linux. Percent-encoded
filename delimiters and raw tool filenames stay literal.

The October 16 tail of session `01a11346-0734-7570-abbc-ae9c35e979d0`
reproduced another missing write preview: Python assembled a section replacement
as `s[:start] + <literal> + s[end:]` before `p.write_text(s)`. Shared extraction
now retains that literal as explicitly partial replacement content, not a
fabricated full-file diff. Reassignment/augmentation before the write prevents
using a stale literal. The changed-file tooltip accepts the existing shared
artifacts directly so it does not discard captured previews when rebuilding
file-only rows. A real SessionView browser test opens the changed-file chip,
hovers AGENTS.md, and verifies both the replacement text and zero disk-diff
requests. The actual tail record also retains its 362-character replacement
through canonical Codex normalization.

The follow-up now resolves those section boundaries against earlier captured
reads in the shared work projection. The actual last AGENTS.md replacement
reconstructs a `+7 −21` hunk starting at line 286. Artifact Map, the changed-file
chip, action-group counters and the individual edit hover share the resolved
edit; groups inherit the enclosing round's resolution rather than independently
guessing before-state. No current-disk diff or transcript/live mixing is used.
Missing/duplicate anchors, truncation markers, a read result received after the
write, a different cwd/workdir, or intervening mutations retain the partial
preview. SSH/container display labels are not sufficient identity proof, so
those remain partial too. Captured whitespace is preserved for reconstruction
so blank lines cannot shift hunk positions; existing display trimming remains
the default. Browser regressions cover both fallback and real plus/minus
previews, including the individual edit-row hover, with zero disk-diff requests.

The first cumulative map implementation accidentally made sparse-tree folder
detection quadratic in the number of artifact events. A synthetic 5,000-event
session touching one file took about 755ms merely to build its tree. Folder
detection now works from unique paths and their ancestors; the same regression
case takes about 12–15ms. Immutable artifact identities replace signatures that
previously reread every diff and preview string, expanded row changes are cached,
and tooltip payloads are materialized only when opened.

The session evolution tracker now reconciles append, tail replacement, rewind,
and changed-middle inputs from their shared item prefix instead of rescanning
all history. Fast input is coalesced to at most ten map refreshes per second.
The Evolution list remains available but is unmounted while collapsed and
windows its first render to the latest 200 matching turns, with explicit paging
for older turns. These gates remove work without unmounting the panel or its
subscription/geometry.

Repeated-read analysis is derived from that same artifact evolution. It only
flags an exact file/range read in a later turn when no intervening write to the
file invalidated the earlier read. Results are cached by the immutable turns
array, so the summary and the Repeated filter share one scan rather than adding
work on every render.

The context inspector is likewise opt-in. It streams JSONL into a compact
timeline that retains request-bearing records but drops unrelated telemetry;
closed panes do no parsing. Replay drives the inspector with the current source
line, coalesced to ten visual updates per second. A live pane polls a byte-range
endpoint and parses only appended bytes, while older context items stay
collapsed/windowed until explicitly expanded.

### Closed live action groups still mounted their rows (2026-10-03)

The Baker `better GLB solve` session made a renderer-only stall reproducible:
its 1.70 GB transcript had 86,351 JSONL rows, while the current app-server turn
alone projected about 4,800 items / 4,600 visual-work entries. The daemon still
served the full thread in tens of milliseconds, but browser diagnostics recorded
4.3-25.3 second event-loop stalls and multi-second `codex-event.settle` spans.
An equivalent local projection spent about 34ms normalizing/building display
entries and roughly 0.2s in a warm full-work overview, so neither explained the
orders-of-magnitude browser freeze by itself.

The live timeline grouped old actions under closed `<details>` elements, but CSS
closure only hid their bodies: every command, result, tooltip, and nested detail
row remained mounted and participated in every streamed Svelte reconciliation.
Closed action groups now retain their `<details>` shell, summary, geometry, and
open-state subscription while unmounting only the hidden detail rows. Opening a
group remounts those rows on demand. A real-browser lifecycle test closes and
reopens the production component to cover both the cost gate and the unchanged
interaction contract.

### Static work-summary pills promoted into hundreds of layers (2026-10-11)

A long-running native instance reached 8.35 GB WebContent RSS and 148% CPU while
the daemon remained below 200 MB RSS and 1% CPU. Renderer diagnostics captured
the discontinuity: a lane remount raised the page from 18 to 709 running
animations, 694 of them `.work-summary-pill-shell`, and from roughly 15k to 26k
DOM elements. FPS fell to 19 while otherwise sub-millisecond Codex event handlers
took multiple seconds to settle through rendering.

Every work-summary pill, including immutable historical and nested action-group
summaries, carried `animate:flip`, an intro scale transition, and permanent
`will-change: transform`. Remounting a long lane therefore promoted and animated
hundreds of static pills at once. Only the current live round's top summary can
actually change arrangement. Motion and transform promotion now apply solely to
that summary; historical and nested summaries keep the same markup, chips, value
pulses, and appearance without individual compositor layers. A Chromium lifecycle
test moves a long live lane offscreen and back, then verifies that the live
summary retains motion while grouped summaries are not transform-promoted.

### App-server history lost turn boundaries (2026-10-06)

The same Baker lane remained slow after hidden action rows were gated. Its
current 40-turn app-server page contained 4,152 normalized messages but only two
explicit `userMessage` items. The history normalizer had discarded each
app-server turn ID, so the shared recent-history window fell back to user-row
boundaries and treated all 4,152 messages as visible. That rebuilt 3,026 display
entries and 500 action-group summaries on every live event; the exact production
projection took about 2.6 seconds before Svelte DOM work, matching 8–16 second
browser event-settle stalls while the daemon itself answered in milliseconds.

Canonical app-server history and live messages now retain their turn ID. The
shared transcript window uses those authoritative boundaries when present,
keeping complete turns and at least the two latest turns without depending on a
user row. The shared visual projection also groups a canonical turn that omits
its user item into the normal work/response shape rather than falling back to
raw message rows. On the captured Baker response this reduces the initial
window from 4,152 to 142 messages, 500 action groups to 6, and the measured
normalization/window/projection/overview pass from about 2.64 seconds to about
82 milliseconds. Transcript sources without turn IDs retain the existing
user-boundary behavior.

### Paused virtual readers drifted during live growth (2026-10-11)

The bounded app-server window could advance its oldest rendered message while
new live rows arrived. The scroll controller then had no surviving semantic
anchor to restore, so a paused reader could move by thousands of pixels even
though tail following was off. The shared window now retains its rendered
start while paused and returns to the normal bounded tail when following
resumes. The controller audit also fixed stale post-restore metrics, native
scrolls racing queued follow work, selection and disposal races, intentional
top-position persistence, and independent scroll memory for nested live-work
bodies. Browser coverage appends enough live rows to cross the virtualization
boundary while the reader remains mid-history.

A subsequent basic live-follow regression came from consecutive app-server
updates arriving in separate Svelte flushes before the first scheduled scroll
correction. The first update correctly captured that the reader was following,
but the newly grown DOM made the second update look far from the tail; it then
superseded the first correction with a false "do not follow" decision. Pending
ordinary follow intent is now sticky across coalesced updates, just like an
explicit send-time follow, while the existing pause generation still lets a
wheel, pointer, selection, or other reader action cancel it. The controller
test reproduces growth between corrections, and the real SessionView browser
test delivers ordinary assistant rows through consecutive live event frames.

Manual scrolling now resumes follow at the real transcript bottom even when
live-work alignment would target a different position. Returning to the end of
a bounded live-work body also restores follow when the outer viewport is at its
tail, even if the outer viewport did not move. A reader's downward scroll can
resume follow while a layout-only change preserves a reader pause.

### 2026-10-16 — round accounting includes child runs

Round headlines previously displayed only the parent's usage. Shared nicifier
accounting now adds descendants once within each parent-round time window, with
a replay-time cutoff, child creation boundary, and a parent/children breakdown.
Missing child files are explicit rather than silently presenting a partial total.
Live child accounting reads app-server only; transcript accounting reuses the
incremental file-stats usage scanner and canonical normalizer. The supplied
`01a13639…` session's 10:51–11:02 UTC round has 146,446 parent new tokens plus
137,779 child new tokens (284,225 combined; cached input remains separate).

Loading is opt-in on visible session surfaces, serial, and source-generation
owned. Refreshes at completion must survive an already in-flight read. App-server
accounting retains usage checkpoints and descendant IDs, not child tool-output
or image bodies. Checkpoint pricing is cached per immutable child snapshot;
replay windows use binary-search bounds. No startup corpus scan, no opening or
resuming child runs, and no changes to scroll ownership/geometry suspension.
Summary chips occupy a full-width second row instead of a compressed central
column. Coverage exercises cumulative pagination, corrected turn snapshots,
fork metadata, descendant cycles, source disposal, replay cutoffs, and actual
SessionView token totals/layout.

### 2026-10-16 — lane return must preserve scroll-follow intent

Reproduced a viewport-only resize turning follow into a reader pause in the real
SessionView browser harness: the browser clamps `scrollTop` upward when the
viewport grows, while `scrollHeight` stays unchanged. The controller tracked
content height but not viewport height, so it classified that native layout
adjustment as scrolling up and persisted the incorrect pause across lane visits.
Track both heights, including programmatic restores. A viewport shrink may emit
no scroll event; the next tail update must retain follow in that case too.

An additional deterministic reproduction left the lane between a tail update
and its animation-frame correction. The transient bottom gap was persisted as
not-following. Save pending follow intent before retiring callbacks owned by the
old scroll element; keep explicit outer and nested reader pauses authoritative.
No new scroll owner, visibility policy, or observer loop is involved.

The existing offscreen browser test only left and returned with no intervening
events. It now delivers a long response while away and checks actual scroll
geometry as well as the follow indicator. A second browser case exercises
viewport clamping followed by offscreen output; controller tests cover both
resize directions and departure during queued corrections. A completed turn's
activity marker is intentionally inactive, so its CSS class alone is not proof
that follow was lost—assert viewport position/follow intent as appropriate.

An independent audit found a further, distinct failure in the bounded live-work
body. A real SessionView test now navigates with horizontal container scrolling
or vertical window scrolling, receives growing reasoning/tool/checkpoint groups
while away, returns across a turn boundary, and then receives another tool item.
Both Chromium variants failed: native anchoring left the nested body 31px from
its new end (`779 - 558 - 190`), and its unconditional scroll handler remembered
that layout event as a reader pause. The outer controller remained unpaused.
The old tests exercised either unchanged content or a long assistant answer;
contiguous tool calls also coalesce, so they did not exercise this body growth.

The shared controller now records each nested body's content/viewport geometry
after its writes and restores. A geometry-driven body scroll retains follow;
pointer input, upward wheel input, and an already-paused body remain authoritative.
Controller regressions fail before this change for content and viewport changes,
and the two Chromium navigation cases pass afterward. WebKit passed those same
navigation cases even before this additional fix: this is a demonstrated
Chromium failure, not proof that the user's all-lane native-app failure has been
reproduced. Native navigation/gesture behavior and the running bundle version
still require correlation with the user's instance.

The subsequent gesture audit did reproduce a failure in WebKit: a real
horizontal wheel gesture (`deltaX=1600`, `deltaY=-1`) over the outer transcript
navigated to another lane but also marked vertical following paused. After
offscreen output arrived, returning stayed detached. Dominant-horizontal
handoff already existed on nested work/code bodies, but not the outer message
viewport. Reuse that handoff there and exclude horizontal-dominant gestures
from vertical reader intent. This WebKit case failed before the two-line fix
and passes afterward; it also checks that an intentional vertical wheel still
pauses following and preserves the reader while later output arrives. The
user's exact gesture remains unconfirmed, and their running native bundle
(2026-10-16 09:01:35 UTC) predates the previous lane-return fixes.

Coverage audit: the previous controller and lifecycle suites did run, but the
browser harness moved a single lane with a transform and the CI browser was
Windows Chromium. Neither exercised a real horizontal wheel gesture in WebKit.
The existing harness now also supports real horizontal/vertical lane scrolling,
instant/smooth return, offscreen work growth, and a turn transition followed by
more output. `TREETOP_TEST_BROWSER=webkit` runs the same lifecycle suite with
Playwright WebKit, and a macOS CI job now runs it alongside the existing tests.
This tests native-engine behavior, not the exact installed WKWebView binary.
The clipboard test requests only WebKit's supported read permission (writes use
the real button gesture), and the artifact test waits for the hover preview to
close before clicking the next control; assertions and real interactions remain.

Final local verification: 673 related unit tests pass, and all 46 real
SessionView lifecycle tests pass in each of Chromium and WebKit (142 assertions
per engine). These include both new failing-before-fix paths and the reader-pause
controls. No native rebuild or production restart was performed.


### 2026-10-24: bounded process ownership across desktop relaunch

The desktop/source launcher now enables a separate loopback-authenticated process
broker. Daemon replacement detaches its transport rather than terminating live
PTYs, saved internal/shell commands, or the native Codex app-server. The native
tray/menu bar exposes counts, reopen, and confirmed Stop all and quit. Closing
the last desktop window leaves the tray visible; browser/native UI heartbeats
renew the lease, while daemon sockets and tray status polls cannot renew it.

Retention expires after 15 awake minutes without a UI. Sleep/long event-loop
pauses restart the full grace period. Generations fence cleanup decisions and
are checked before each resource; a returning UI acquires its lease before
mounting/restoring sessions. Closed-column cleanup additionally checks aggregate
viewers across daemon controllers. Windows kernel job ownership reaps descendants
on broker crash; Unix uses a pipe-EOF process-group guard. Background saved
commands use hidden broker-owned PTYs while retaining their saved run-mode label.
External application/terminal launches remain explicitly untracked.

Recovery snapshots offer an explicit compact checkbox list when processes were
lost: agent sessions selected, project commands and plain terminals unselected.
No command is restored before that decision. Broker logs rotate at 2 MiB and
record identities, leases, pause detection, cleanup proposals/cancellation,
confirmed exits, and failures without terminal output or environment secrets.
Versioned executable copies permit replacing the app bundle while the broker
runs, and retain at most three generated versions. Protocol/identity mismatch
fails closed rather than starting a second owner.

Regression checks cover real daemon replacement with the same broker/PTY/PID,
forced broker crash cleanup, native Codex turn reattachment, saved command
registration, explicit/idempotent recovery, pending-expiry cancellation, sleep,
and multiple active viewers. A headless browser checks the restore selection,
Skip all, and a 390px window. Native tray/menu-bar interaction still needs manual
verification on each target OS; do not restart the production daemon to test it.

Recovery remains gated until the canonical selection has been reconciled into
shared preferences and explicitly acknowledged. Recovery matches defined owner
or terminal IDs (never two missing IDs), and replaces shell attachment sources
with the restored PTY ID. Temporary workspace copies exclude broker credentials,
locks, recovery manifests, logs, and generated executables.

Additional safety regressions confirm that Stop all waits for in-flight launches,
a watcher ignoring Ctrl+C is reaped as a tree, and native Codex failure cannot
terminate another broker terminal or leave its own turn marked active. One-shot
speech cleanup belongs to the broker and checks its original process generation
before stopping a thread, so a delayed timer cannot start a replacement process.
Validation: CI-style unit run 4,437 passed (69 existing opt-in skips), all 49 Node
browser cases passed, subsequent focused ownership/recovery tests passed, and
Windows Go helper tests passed against a real ConPTY watcher. Existing repository
type-check errors remain outside this change; new broker modules compile without
new reported type errors. No application bundle or production restart was run.


2026-10-24 Windows console follow-up: remove the unrequested application-toolbar
process counter; recovery UI remains outside the toolbar. Bun 1.3.14's
--windows-hide-console still produced a console-subsystem PE, so native builds
also set our daemon and broker artifacts to IMAGE_SUBSYSTEM_WINDOWS_GUI before
packaging. The Go helper uses -H=windowsgui; background child spawns request
windowsHide. A compiled fixture checks the PE and GetConsoleWindow() == 0.
The rebuilt real daemon/broker/helper all have GUI subsystem headers; an isolated
built-broker run logged consoleAttached=false, and forced broker termination
reaped its fixture session. Task Manager kill cleanup remains intentional.
Windows installer rebuilt at artifacts/stable-win-x64-Treetop-Setup.zip; production
app/daemon and existing sessions were not restarted or replaced.

Follow-up after installing: the daemon was the new GUI executable, but the
preserved live broker and helper were still the older console-subsystem binaries.
Do not kill those just to pick up an update; they own active sessions. Broker
connection logging now records reuse (PID/generation) versus a fresh executable.
A separate compiled-GUI fixture reproduced raw Bun.spawn opening a visible
PowerShell console; windowsHide made it pass, including stderr/nonzero exit
handling. Audit background utility launches (Git fetch, application discovery,
focus helpers, SSH, project commands, picker wrappers and native startup cleanup)
to request windowsHide explicitly. Bun's shell already hid its children in an
independent compiled-GUI probe. Merely seeing OpenConsole and a Codex-owned
PowerShell in the process tree was not evidence of a visible window: direct
checks of both normal and unsandboxed diagnostic PowerShell processes returned
GetConsoleWindow()==0 and Visible=false. The editor-discovery regression also
runs real detection from a GUI executable against console-subsystem locator
fixtures and verifies every launched locator remains invisible. No live
broker/helper/session was stopped during diagnosis.
Validation after the utility-launch audit: 4,443 unit tests passed, 69 existing
opt-in skips, zero failures; the strengthened compiled editor-discovery probe
also passed independently. Rebuilt artifacts/stable-win-x64-Treetop-Setup.zip
and verified the daemon, broker and helper PE GUI headers inside the packaged
archive itself. The production app was not installed or restarted.

2026-10-24 Windows native refocus: production launcher logs reported a focused
Chrome_RenderWidgetHostHWND while browser diagnostics timed out with
documentFocused=false. Reproduced this with two isolated Electrobun/WebView2
windows and a plain textarea: the renderer-targeted repair returned true but
actual SendInput characters never arrived. Select the visible, in-process
Chrome_WidgetWin_0 controller host instead; its focus handler activates the
WebView document. Read focus from that host's thread, not Chromium's separately
cached renderer input queue. Preserve the already-restored fast path to avoid
resetting working focus on duplicate activation notifications. Attach all needed
host/target input queues and detach them even if a later attachment fails.
Native diagnostics now include worker/host/WebView thread IDs.

With the production adapter, the isolated native fixture accepted Windows
keyboard input after three consecutive returns without a mouse click (k, kk,
kkk), with documentFocused=true after each return. Separate local app-data and
loopback fixture servers kept production sessions and WebView profiles untouched;
keyboard injection was guarded by the fixture's foreground HWND. Regression
tests cover controller-host selection and queue cleanup, and the existing real
browser test still covers last-input restoration, selection, dialogs and search.

2026-10-24 tray lifetime correction: exitOnLastWindowClosed was mistakenly nested
under build.runtime. Electrobun's CLI serializes config.runtime at the top level;
the installed Resources/build.json therefore contained runtime:{} and the SDK
quit the native tray owner on the final window close. Move runtime to the top
level, validate the config with ElectrobunConfig, and log the packaged runtime
value at native startup. The broker owns the actual sessions/processes; the
native launcher owns the tray/menu-bar icon and now stays alive after closing
its last window. Existing bounded lease/shutdown behavior remains in control.

The regression failed before the move and passed afterward. An isolated real
Windows SDK lifecycle test read the corrected runtime configuration, closed its
last window, verified the OS still recognized its tray icon using
Shell_NotifyIconGetRect, and delivered a native tray callback to reopen a window
in the same process. Explicit quit removed the tray icon and exited. All windows
and profiles belonged to the fixture; production sessions were not touched.
No Treetop/installer build was run for this correction: the user now builds.

### 2026-10-25: restored terminal sidebar state and quarter-turn squares

Shell restoration previously merged columns without publishing the same live IDs
used by the dock. An early terminal snapshot or remote terminal could therefore
leave a surviving server hidden until its view mounted. Restore now publishes
columns and live IDs together, preserving unrelated agent IDs and clearing known
exited shells. Live shells also remove stale persisted Resume cards for the same
terminal. Regression coverage exercises restoration followed by dock eligibility
without mounting a terminal view; 176 focused tests pass.

Live shell squares now turn 90 degrees every 1.5 seconds, with pauses between
turns, even when the server is quiet. Exited terminals remain static; reduced
motion disables the animation. No app build or production restart performed.

### 2026-10-25: Windows borderless window

User clarified that the native caption must be absent, not merely dark.
Windows now selects Electrobun hiddenInset: it removes the caption area while
retaining native resizing. Other platforms retain their existing window style.
A six-pixel transparent top grip uses the SDK drag-region behavior without
adding a visible bar. Windows tray controls expose minimize, maximize/restore,
and close-window (existing bounded session retention), separately from Stop all.
Removed the obsolete caption-color code and title-based window lookup; icon
setup uses the SDK HWND, retries on DOM readiness/focus, and logs failures.

A hidden isolated native SDK fixture measured the real client-area top inset:
default was 31px; hiddenInset was 0px, with resizing retained. Fixture exited
cleanly and did not connect to production. Platform selection and fullscreen
restoration tests pass. No Treetop/installer build or production restart.

### 2026-10-25: checked Windows installer and broker-preserving handoff

Replace the SDK's delete-in-place extractor during build-summary with a standalone
GUI setup executable embedding the checked app archive. Stage and validate before
requesting any exits; serialize installers with a lock. Install-local, expiring
PID-targeted prepare/exit requests require all installed UI/daemon workers to
acknowledge broker availability. UIs exit first and save window state; the daemon
then detaches from the broker. No forced process termination and no broker stop.
Dev builds/workspace brokers never participate. External daemon-owned commands
block handoff. A missing/old responder fails visibly before any exit requests.

After confirming no installed executable is running, rename the old installation
to a rollback directory, move staged files into place, and verify build metadata.
Failure rolls back; successful installs recreate shortcuts and relaunch before
showing confirmation so a modal dialog cannot consume the broker absence lease.
Errors show a persistent dialog and append to stable/installer.log. Old rollback
copies are pruned only when no executable runs there. SDK launcher templates no
longer globally terminate other WebView2 hosts during startup/shutdown.

30 installer/launcher/broker tests pass, including the real surviving terminal PID
across production handoff state transitions, plus 15 focused native/update tests.
First migration from an already-running pre-handoff version is intentionally
blocked with an explicit message: it cannot be remotely taught to detach safely.
The user requested the saved Treetop build command after validation; installation
and production restart remain user actions.

Follow-up: the first live update failed with EPERM renaming app. Read-only PEB
inspection confirmed the workspace-copy broker (44700) and PTY helper (61852)
both retained installed app/bin as cwd. Executable-path preflight cannot detect
that directory lock. Spawn new brokers with workspace cwd (logged explicitly).
For existing owners, a Windows directory-rename failure uses a file-by-file
transaction, leaving directories in place, retaining old files in the rollback
folder, and reversing completed moves on failure. Log this fallback; if rollback
itself fails, retain staging and backup and do not reopen a mixed installation.
No broker/helper termination is needed. The installer failure had reopened the
old app, so its visible caption did not test the staged borderless change.

18 focused tests pass, including real Windows cwd-lock update and verification
rollback fixtures (helper remains alive), and a real daemon replacement that
renames its old launch directory while preserving the same terminal PID.
Focused installer TypeScript check passes. No rebuild or production restart.

### 2026-10-25: broker startup replay backpressure

The running broker repeatedly closed new controllers with code 1013 while
replaying terminal scrollback before its ready message. The daemon treated the
interrupted handshake as fatal, so the desktop reached an unavailable local page.
Replay now yields and drains the socket between terminal snapshots, retaining
the live-stream 1 MiB limit and an eight-second startup bound. The daemon remains
available and reconnects after an initial 1013 from an older live broker; it does
not kill or replace that owner. Incompatible protocol handshakes still fail closed.

A real WebSocket regression transfers 24 full 256 KiB terminal payloads in order:
the unpaced implementation disconnects before ready, the paced implementation
passes. Initial-disconnect recovery and protocol rejection also pass. Six lease/
restore checks and five installer handoff checks pass. Real PTY replay and two
process-lock installer tests cannot execute in the restricted environment because
Bun child-process creation fails with EPERM. Both the normal build and direct UI
build fail with the same process permission restriction. No installer was run and
no production broker, helper, daemon, or session was restarted by this work.
The existing in-memory broker requires a later user-authorized restart to load
the replay fix; installing a new executable cannot patch a live broker's code.

Follow-up validation outside the restricted sandbox: all 22 broker/installer
tests and six lease/restore tests passed; the Windows installer built and its
embedded payload verified. Production broker 44700 had already expired its lease
at 11:52:26 UTC and completed cleanup at 11:52:32. No agent-issued stop caused
that exit. The stranded window initially refused the installer handoff because
its daemon was unavailable. Starting the fixed flat-build daemon restored the
page; the next cooperative handoff installed successfully at 11:59:20 UTC.
The installed window reopened, browser verification rendered session history
without JS errors, and seven stopped sessions remained offered for explicit
resume. Daemon 50816 runs from build/supergit-native; broker 37192 runs from its
workspace copy. Neither is restarted for the subsequent window-control repair.

### 2026-10-25: restore the original styled native window

History identifies f9be39d as the original dark native caption implementation:
default Windows chrome with DWM dark mode, caption #23261d and text #e8e8e8.
October 24's a605327/9cc99eb retained it; October 25's 94e456d explicitly removed
the DWM styling and selected hiddenInset, leaving only an invisible drag strip.
The exact earlier styling failure reported by the user is not established by
the logs: the original title-based HWND lookup and DWM failures were silent.
Restore default native chrome and the original DWM colors, targeting the SDK's
exact HWND, refreshing on readiness/focus, reporting HRESULT failures, and
releasing the DWM library on window close. An attempted HTML replacement was
rejected by the user and removed; no injected title bar or drag strip remains.
Windows owns title dragging, resize edges, minimize/maximize/close, and snap.

All 20 native icon/caption/launcher tests pass, including actual DWM set calls,
invalid-HWND error reporting, and default native caption/resize hit testing.
The shell-only rebuild and installer completed at 12:17:31 UTC. The installed
caption visibly matches the original dark olive styling. Real mouse dragging
moved the window; the live resize automation was inconclusive and was stopped
when the user questioned the movement. No further window manipulation was done.
The daemon and broker retained PIDs 50816 and 37192 throughout the shell updates;
the broker remained connected and subsequently reported nine live terminals.

### 2026-10-25: missing saved-command sidebar squares after reconnect

Verified dev:pwa was present in the running command registry but absent from
/api/shells. Internal command registration persists terminal metadata without a
shell transcript header; the sidebar restore endpoint previously enumerated only
transcript headers. Merge live internal command headers into /api/shells using
broker terminal liveness, retaining saved project/worktree path and actual cwd.
Deduplicate by terminal ID and exclude external or exited commands. Existing
sidebar restore logic then sees these terminals before their columns mount.
28 command lifecycle and shell restoration tests pass. No build or restart.

### 2026-10-26: diagnose installer auto-launch disappearance

Installed metadata matches the latest 00:36 local build. At 06:51 UTC the
installer-created UI reached window creation then disappeared without a close,
handoff, or crash record; the manual desktop launch 14 seconds later survived.
No Windows Application Error/WER event or crash dump was found. Both plain and
compiled GUI installer-parent fixtures successfully launched the real SDK native
launcher with a hidden isolated WebView and survived parent exit. Thus parent
exit alone is not established as the cause; the original failure remains unknown.

Setup previously discarded all native launcher/Worker stdout and stderr. Capture
it in stable/installer-launch.log and observe the launcher for five seconds;
report early exit with PID, code, and log path, without blindly launching again.
Success stays silent and does not wait for the application's full lifetime.
Nine installer tests pass, covering early failure output and healthy survival.
No production restart, installer rebuild, or claim that the root cause is fixed.


### 2026-10-27 Windows post-install startup failures

Installer logs now confirm that the 14:28 UTC installation verified correctly,
but native Bun PID 134200 exited with 3221226505 (0xC0000409). The first manual
launch (14:30:52) also stops logging before WebView readiness; the 14:31:06 launch
survives. No normal close event or matching Windows application error/dump was
available. Four isolated hidden SDK launches did not reproduce the crash, so
its underlying native cause is not established.

Remove the early focus/scripting window: defer native input restoration and
frontend focus scripts until dom-ready, cancel on close, and log that readiness.
Installer launch now requires a per-attempt WebView-ready receipt plus a short
survival interval, instead of merely observing a living launcher for five seconds.
Retry up to twice only after a confirmed launcher exit before readiness. Never
retry a still-living timed-out app or an app that fails after observed readiness.
Log retries and final readiness. This provides bounded recovery from the observed
transient startup failure without touching the daemon, broker, or session PTYs;
it is not evidence that the native crash cause has been eliminated.
### 2026-10-29 Background Git index-lock contention

Worktree detail, source-control, summary, and diagnostic status/diff reads now
pass `git --no-optional-locks` explicitly. Ordinary status refreshes can rewrite
the index stat cache and briefly contend with agents performing Git writes.
A real-repository regression changes only a tracked file timestamp, verifies
Treetop leaves the index bytes unchanged, and checks that ordinary status still
refreshes that same fixture. This is scoped to each read invocation: agent
terminals and intentional Git writes retain their normal locking. Fetch/ref
locks remain possible; this change does not delete locks or alter fetch behavior.
### 2026-10-29 CLI typing latency investigation

The native Treetop renderer, GPU process, and terminal broker were the busiest
processes during a short CPU sample. Approximately 11 GiB RAM was free. Live
HTTP probes responded in 5�82 ms, while earlier UI diagnostics recorded
378�1189 ms frames. This does not establish the cause of current typing latency.
The workspace daemon.log also records a 448-second repo load; this remains a
separate contention lead. The daily launcher-owned daemon log can be empty when
an existing workspace daemon is reused; inspect the workspace daemon.log too.

Terminal diagnostics now measure key-event timestamp to socket send, input to
first subsequent output (not necessarily its echo), and xterm output queue/parse
time. Slow samples include renderer type, visibility, WebSocket buffered bytes,
and pending output bytes. Logs are throttled to one per terminal per 10 seconds;
rolling timings are bounded. No input text is stored. Pending input expires after
10 seconds and is cleared on reconnect. GPU context loss can leave an already
visible terminal using DOM until a later reveal, but this was not confirmed live.
No production reload, session input injection, build, or restart was performed.

### 2026-10-29 Slow startup and delayed command clicks

- Live workspace `daemon.log` records `/api/repos` taking 448�465 seconds, and a later refresh 87 seconds. At 07:15 UTC, all 15 process-scan worktree lookups timed out. These are real refresh delays, not merely splash-screen timing. Per-worktree timings include limiter wait; they do not identify an individual slow Git operation.
- A sampled `/api/ui-context` request took 4485 ms with only 0.625 ms reported server service time. Browser/transport scheduling and daemon refresh latency both need consideration. A later disk sample showed 1% busy and no queued I/O; this does not exclude earlier disk contention. The daemon sampled at about 5.2 GB working set.
- Command chips now immediately show pending state and suppress repeat clicks until their callback settles. Existing-terminal verification has a five-second timeout, routes to the project's daemon, and reports failure without discarding the terminal mapping or guessing that the command exited.
- UI context publishing now allows one normal request in flight and coalesces pending updates to the latest snapshot. Window withdrawal still bypasses that queue, so closing cannot leave stale presence merely because a normal report is stalled.
- Validation: command-row browser regression failed before the change and passes afterwards; 69 focused unit tests pass; App, OpenInActions and TerminalView compile. No app build, restart, or live saved command execution. These fixes address silent clicks and request accumulation; the underlying multi-minute Git refresh cause is not yet established.

### 2026-10-29 Terminal broker replay allocation fix

Isolated session discovery completed in 567 ms (worst sampled event-loop delay 130 ms), whereas live scans took 48�74 seconds. Direct loopback probes established TCP in under 1 ms but sometimes received no HTTP bytes for four seconds, including memory-only routes. This establishes daemon responsiveness problems but does not identify fetch as the cause.

BrokerBackend copied its entire 256 KiB replay tail for every output chunk. Replaced that with fixed-capacity circular storage; subscribers still receive an independent chronological snapshot, and live subscribers receive the original output. A 20,000 � 80-byte synthetic workload allocated 5.24 GB in the old path and took 486 ms, versus 3.8 ms with 256 KiB storage in the new path. This is a measured hot-path improvement, not proof that it accounts for the complete live stall. Regression covers wraparound, oversized chunks, reset, and snapshot ownership.

### 2026-10-29 Confirmed synchronous Windows Git launch stalls

The rebuilt UI measured input-to-first-output delays of 1550 and 4934 ms with WebGL active, zero websocket buffered bytes and zero queued renderer output. An isolated Bun.spawn(["git", "--version"]) probe measured the synchronous spawn call itself at 922, 2588, 1564 and 4037 ms. Awaiting subprocess completion does not prevent those creation-time stalls on the main thread.

The daemon now dispatches listWorktrees, listRemotes, getWorktreeDetails and fetchAll to a bounded background worker (four operations at a time). The worker lives in git.ts, executes the same implementations, rejects outstanding requests on failure, and is embedded as an explicit native compilation entrypoint. Ordinary direct module consumers retain their original behavior unless worker dispatch is enabled. A real Git query taking 1572 ms produced only 14 ms worst sampled main-thread timer delay after dispatching through the worker. Ninety Git/scheduler tests passed. This isolates these background Git launches; other process-launching paths may still need investigation if latency remains.

### 2026-10-29 Installed Git worker and duplicate Windows tray hosts

Installed build 08:19:19 failed all 15 repository worktree lookups with
ModuleNotFound resolving ./packages/daemon/src/git.ts. The worker-entry build
correction was saved at 08:19:26, after that build started. Compilation now
pins the root directory. A regression compiles and runs the worker from an
unrelated temporary directory and asserts actual repository worktrees.

Two native hosts shared the same daemon: closing the first window retained its
tray, then launching the shortcut created another host. Installed Windows
launches now claim an exclusive loopback endpoint derived from the install
path before accessing the daemon or creating a tray. A duplicate requests
reopen/activation, waits for acknowledgement, then exits. Behavior coverage
checks duplicate rejection, reopen, and ownership release/reacquisition.
Existing old hosts need the next installer handoff to retire them.
The live broker reported ten terminals: seven sessions and three commands.
No live daemon or broker was stopped during diagnosis or building.

### 2026-10-29 Sessions hidden behind cold Git detail reads

The repaired installed worker still left the UI without sessions while the
broker held seven sessions and three commands. A separate source daemon with
one actual repo spent 21.4 seconds enriching it (16.4 seconds in worktree
details). Four concurrent compiled query groups completed in 30.6 seconds:
the earlier 15-group timeout showed excessive latency, not a proven permanent
worker deadlock. Timed-out process scans also kept queueing duplicate reads.

Worker reads now share identical in-flight operations without retaining stale
results after settlement. Fetches use a separate one-slot limiter, so network
waits cannot occupy the four read slots. Repository streaming publishes real
worktrees and agents before waiting for status/selected-remote details, then
publishes the completed snapshot. Cached details are preserved when available;
cold details use the existing empty-detail shape. The UI upserts repeat repo
messages and counts each repo only once.

A regression holds detail enrichment unresolved while asserting the session
snapshot is already published. Against the fifteen registered paths in a
separate temporary workspace, first repo/session rows arrived at 7.7 seconds
and all fifteen initial snapshots by 35.9 seconds, while final status work was
still running at the probe's 45-second deadline. A single-repo run published
sessions at 703 ms and final details at 9.5 seconds. These are isolated timings,
not confirmation of the installed UI. The live broker was not stopped.
198 worker, refresh-plan, and UI characterization tests passed.

### 2026-10-29 Fastvid Codex lock after broker-preserving handoff

The broker retained PID 130416 / terminal t_mvtb77u5_34_8783ea05, initially
owned by a synthetic __new__:codex source. The discovered real session ID was
01a186e0-16a5-7d73-97f8-6eabd4c2440f. After update, another resume process
(t_mvtbecgt_37_12f92437) displayed Codex's open-in-another-app / R-to-retry
lock screen. Read-only replay confirmed the original terminal had completed
its work while the duplicate was blocked on the lock.

Recovered the running original by binding its real session ID, stopping only
the verified lock-screen duplicate, and correcting its saved attachment.
The original process and broker were left running. OpenSessionsStore had
intentionally discarded attachTermId on load, based on the obsolete assumption
that daemon restart destroys PTYs. It now retains the attachment as a candidate;
reconciliation validates live ID, cwd, agent and resolved/synthetic owner before
preferring it. A mismatching resolved owner is rejected. Both source-promotion
paths also bind the real owner explicitly and retain an existing attachment.
Tests cover persistence, original-over-duplicate preference, avoiding background
respawn, and rejecting another conversation. The prior drop-on-load test was
deliberately updated for the persistent-broker lifecycle. 345 focused tests pass.

Action-log review: 2026-10-29 command clicks took 19.994 seconds (248.9 ms server),
14.351 seconds (20.2 ms server), and 6.834 seconds (3.36 seconds server).
An open-default request took 1.443 seconds with 22.5 ms server service time.
Outside-server latency is measured evidence, not proof of browser queueing.
2026-10-28 push failures took about 60-71 seconds, mostly inside the server;
successful pushes ranged about 10-44 seconds. Push uses a 60-second operation
timeout and first awaits worker-based remote enumeration. No push was retried
or initiated during diagnosis; its network/auth/hook cause remains unresolved.

### 2026-10-29 New live Fastvid column hidden after source promotion

The session-did-not-render/layout-preserved message is a dock reveal check,
not a caught rendering exception. The newly created Fastvid session remained
saved with its real transcript source and live attachTermId, but
filterToExistingSessions accepted only synthetic sources or sources already
present in the slower per-repo agent inventory. Source promotion therefore
removed its visible column until discovery caught up. The dock already exempted
live terminals; the strip did not. Pass the verified live terminal ID set into
the strip filter and retain those sessions even before discovery. A failing
regression now passes and still excludes dead attachments with unknown sources.
346 storage/routing tests pass. The installer is rebuilt to include both this
fix and the handoff attachment/owner fix.

2026-10-29 interactive input and git-status follow-up:
Logs show /api/repos streams taking 149-304 seconds and single-worktree HTTP
refreshes waiting 37-44 seconds outside server execution. Push/pull UI success
paths each called load() twice, and mutation SSE also started a full reload.
Push/pull now refresh only the changed worktree on the priority Git lane,
include details in both response and broadcast, and patch badges directly in
local/remote UIs. Active-worktree polling now applies its JSON response rather
than depending exclusively on SSE. Retained cache snapshots are patched while
advancing the build generation; existing in-flight builds remain shared to
avoid duplicate fanout. Older daemons without details retain full-load fallback.

The Go PTY helper read spawn/write/resize/kill on one serial stdin loop. A slow
ConPTY/process creation therefore blocked input and stop commands for all
existing PTYs. Spawn commands now run on one bounded background lane; existing
terminal controls are handled by the reader immediately. Commands for a
pending terminal queue behind its own spawn and retain order. No PTY/session
is dropped or remounted. The deterministic blocked-spawn regression passed
20 repetitions, and the full Go helper suite passed.
Optional UI fetches, transient discovery, active-status polls and background
TUI restores yield while editable fields/xterm are being typed into, resuming
after the existing 600ms typing grace. Subscriptions and layout remain mounted.
The running production broker/helper was not touched. An installer handoff
preserves that existing broker, so helper scheduling takes effect only with a
new broker after existing sessions are safely finished; UI/daemon changes can
apply independently. No claim that every remaining latency source is solved.
The Git worker now also reserves an interactive status lane, independent of
its four background read slots and network-fetch slot. Explicit fresh reads
bypass in-flight coalescing so a post-push status cannot reuse a pre-push query.
Older dashboard generations cannot overwrite the per-worktree details cache.
287 targeted UI/daemon tests pass, including saturated-background priority,
typing grace, cache generation fencing, direct zero-ahead/behind patches, and
preserved session/row identity. App.svelte compiles; Go helper suite passes.

2026-10-29 stop/Zen/activation follow-up:
The installed app launched on port 27788 at 11:32 UTC; 27787 was not listening
when inspected. Read-only terminal inventory on 27788 responded in 9ms.
The user's stopped Treetop Codex terminal t_mvtfuhx1_49_cda49883 / PID 17164
reached the surviving broker at 11:37:39.142 UTC and exited at 11:37:39.281
(139ms). This rules out a slow agent shutdown for that attempt. The daemon
also logged a 318,564ms full-repo refresh around the stop. A separate observed
input-to-next-output delay was 5,455ms in needle-cloud at 11:33:56; both socket
buffered bytes and client queued output bytes were zero. This metric does not
prove echo or localize the delay by itself.

User reports strongest delay during Zen project/session switches and app
activation. Found that TerminalView's four-ms replay budget measured async
xterm.write enqueue cost, so a 256KiB replay could enqueue every chunk before
parsing completed. Added an ordered callback-driven queue: one 16KiB parser
write at a time, a frame yield before the next chunk, immediate small writes
when no backlog exists, and generation-safe clear/dispose. All bytes remain
ordered, and sessions/subscriptions are not reaped. This fixes a concrete
replay scheduling flaw; it is not proof of the cause of every input delay.

Existing terminal sockets now advertise a Stop control and acknowledge it
after broker acceptance. SessionView's requestTerminalStop uses that transport
when available, bypassing occupied HTTP request slots, with HTTP fallback for
older/remote daemons without the capability. An unconfirmed socket stop
rejects rather than automatically issuing a second HTTP stop. These changes
work with the existing broker and do not require stopping other sessions.

47 API/replay tests pass. Native socket teardown was additionally confirmed
with Bun 1.4.4; Bun 1.3.14 on Windows omits abrupt-close events in a same-process
fixture, so the portable close-event unit test drives the browser event
contract directly. Existing headless Edge session-focus browser regression
passes under Node's intended test runner (Bun's runner timed out its harness).
No production terminal input was injected and no process/session was stopped
by this investigation. No visible test windows were opened.

2026-10-29 focus-return refinement:
The user still observes delayed input, possibly after activation or Zen
project/session selection. Latest installed build remains 11:59:56 UTC.
Native activation logs finish focus routing in roughly 65-85ms, while browser
logs often show two caret restorations about 280ms apart for one activation.
A later 1,906ms input-to-next-output sample had zero socket buffered bytes and
zero queued replay bytes; that alone cannot locate the entire delay.

Reproduced an unnecessary second DOM blur/focus in the headless browser test:
ordinary focus restores the caret, then the delayed native event cycles it
again. De-duplicate a native notification within one second of successful
restoration when the same input is already focused and no blur occurred.
A real blur resets the guard; missing DOM focus and later activation still
repair normally. Tests cover both no duplicate cycle and later repair.

Also found focus resume competing with first input: session polling ticked
synchronously on onResume, and App's delayed load ran after 800ms even during
continuous typing. Both catch-ups now coalesce and wait for a typing pause;
periodic session polling also yields during typing. Registrations, cached
state, terminal sockets and row geometry are retained. A generation fence
cancels deferred work during teardown. No claim that these two fixes explain
every observed input delay; additional broker/helper/client delay is possible.
34 idle/poll tests and the headless Edge caret-restoration regression pass;
App.svelte compiles. Production has not been restarted or given synthetic input.

2026-10-29 background request congestion:
The latest reported alerts were local background requests timing out with
roughly 16 requests outstanding: ui-context at 10s, background/status at 12s,
and active-sends at 15s. UI-context already coalesces in-flight reports, so
that publisher is not being changed speculatively or its errors suppressed.

Found a process-scan backpressure hole: a 1.5s Promise.race around process
sampling returned while the PowerShell query continued. After the 750ms
throttle expired another poll could launch a second query. External scans
similarly abandoned their 3s query, plus launched one extra git worktree list
per repo (15 sequential one-second waits in the user's logs).

Process stats now use a seeded stale-while-revalidate snapshot on the 5s panel
cadence. HTTP reads return immediately even during the first sample; the real
underlying scan stays single-flight until it settles. External discovery reuses
registered roots and the watcher worktree inventory, and retains its actual
query rather than racing an orphaning deadline. Visible rows/subscriptions
remain intact. Windows CPU sampling uses Get-Process cumulative CPU deltas
instead of the slow full-machine WMI performance table; the first reading is
a zero-CPU baseline. All PowerShell discovery queries are serialized, bounded
to their own 15s lifetime, and run in a separately embedded worker so Windows
process startup cannot stall the daemon's terminal input loop. These limits
apply to read-only diagnostic queries, not user/project commands or agents.
The compiled daemon explicitly embeds procs.ts as a worker entry.

34 targeted cache/concurrency/process tests pass, including retained slow
in-flight scans, CPU delta/reset parsing, owned-query timeout, worker query
output and main-event-loop availability. Build and compiled-worker smoke
verification follow. Production processes and live sessions were untouched.
Compiled verification passed in an isolated daemon with a disposable PTY:
first /api/processes response 9ms, peak paired health/active-sends probe 18ms
while sampling ran, and a real 20,566,016-byte working-set reading arrived
from the embedded worker. Only fixture processes were stopped. Installer
rebuild completed (buildTime 2026-10-29T15:15:21.316Z); embedded payload checksum
verification passed. The new installer was not run against production.

### 2026-10-29: quiet turns and worktree poll connection starvation

Removed the ten-minute Codex inactivity cutoff: silence during an open turn
is not completion. Explicit completion, interruption, and terminal exit still
clear activity. A regression fixture recovers an eleven-minute-old open turn.
Dock CLI activity now reads the shared lifecycle store directly, independent
of whether a collapsed/unloaded session view has reported its working state.

Installed-app logs still showed background-status/UI-context timeouts and a
worktree-details GET failing after 298 seconds. The focused-worktree poll now
opts into an immediate 202 response with any cached details. One real refresh
per worktree/remote runs in the priority lane, coalescing repeated polls until
completion. Existing cache patches and SSE deliver fresh badges. Explicit
refreshes and post-mutation reads retain awaited freshness. This addresses a
confirmed source of connection pressure; other live renderer/network stalls
are not yet ruled out.

305 targeted activity, cache, refresh-plan, Codex event-stream and server-helper
tests pass. Production processes and live sessions were untouched.

### 2026-10-29: automatic review for new Codex CLI sessions

Fresh Codex CLI creation, context handoff, and fresh-conversation restart now
snapshot approvals_reviewer=auto_review when no explicit reviewer was saved.
The existing on-request/workspace-write defaults remain. Explicit reviewer
choices win; restore/migration and existing session command generation keep
their prior settings. 254 storage/menu regression tests pass, including fresh
versus restored defaults and the resulting CLI flags. Svelte compilation passes.

Flowering vine implementation: stable seeded plant families reuse the existing stem path, leaves, lifetime persistence and two-second tick. Cacti use fixed growth paths with later arms; prickly pear pads attach to their parent. Botanical SVG is replaced only when its generated geometry changes. No continuous animation or extra layout measurement. Preview lives in demos/vine-garden.html. Regression coverage checks fixed old trunk segments, staged branches, attached pads, stable varieties and finite geometry.

Repository reload 502 investigation: health remained 200 while /api/repos waited over 70s. The shared in-flight path awaited enrichment before returning any response; Bun idleTimeout=30 could close it. Reload waiters now stream a fresh manifest immediately and blank NDJSON keepalives every 10s, then replay enriched repos. Fresh scan streams also send keepalives. Regression exercises manifest-before-completion and heartbeat delivery.

### 2026-10-30: push/pull success held behind badge recompute

Needle Cloud push event 2026-10-29T17:41:52.110Z recorded actual Git success,
while its HTTP request timed out at 17:42:45.198Z (90 seconds total). Both
mutation handlers awaited runWorktreeRecompute AFTER recording success, so a
slow Git status/diff or queued priority read turned completed mutations into
misleading network errors. Recent wt-summary requests also took 18-30 seconds.

Push/pull now acknowledge success after their event is persisted and schedule
the fresh badge recompute asynchronously. Completion still patches the caches
and broadcasts the existing detailed change event. The UI recognizes refreshing
and skips the full-dashboard fallback fetch while that targeted update runs.
Older daemon responses retain their prior handling. Git mutation semantics and
timeouts are unchanged. Two regression tests verify immediate return despite
blocked refresh and that refresh failure cannot turn mutation success into an
error. 16 targeted tests and Svelte compilation pass. No production operations,
user push/pull commands, build, or restart were performed during diagnosis.

### Dev-only backend recovery (2026-10-30)

The dev launcher now checks whether its backend is still listening. After a
15-second startup/restart grace and three consecutive connection refusals
(two-second cadence), it replaces its owned Bun watcher/runtime. It retries
twice, then stays available with an actionable error instead of looping.
Timeouts and other probe failures never cause a restart. A minute of sustained
health restores the retry budget. Windows recovery targets the watcher and its
direct watch runtime, preserving detached descendants such as broker helpers;
it does not kill a port owner or an arbitrary process tree.

Vite alone serves a dev health endpoint and injects a warning dialog after
roughly thirty seconds of failed backend checks. Dismissal lasts until the
backend recovers, and recovery closes the dialog. A reload action is available.
The plugin is excluded from production builds and standalone Replay Lab.
Tests cover bounded retries, grace, overlapping checks, timeout non-restart,
real Bun watcher replacement with a preserved detached helper, header limits,
production exclusion and dialog lifecycle in headless Edge. The dev pair was
restarted to enable recovery; both dev ports returned 200 afterward. The
production broker PID 89956 remained alive. The initial manual dev tree stop
also terminated old dev-owned descendants; the narrowed recovery avoids that
broad shutdown behavior.

### Repo loading and cached history previews (2026-10-30)

Measured a 214.7-second repo response, with 183 seconds attributed to a slow
worktree including queue time. Direct reads in needle-engine-build-pipeline
showed status and dirty-line diff exceeding diagnostic deadlines; even last
commit and remote reads took 4.9s and 7.3s. The shared Git worker now reserves
inventory capacity independently from status, optional dirty-line counts,
interactive refreshes and fetches. A selected remote matching the tracked
branch reuses porcelain ahead/behind values instead of launching redundant
symbolic-ref/ref-existence/count commands. Slow worker logs separate queue
and execution time.

Repo streams publish usable worktree/session geometry without awaiting status
or line counts. Concurrent callers replay latest rows and subscribe to the
same scan instead of waiting for its final array. Disconnecting one caller
leaves other subscribers and the scan heartbeat intact. Dirty line counts
refresh in a separate single-flight lane, preserve previous values during
refresh and cannot overwrite a newer status snapshot.

A small atomic .cache/worktree-discovery.json inside the workspace preserves
last-known topology across daemon restarts. It stores neither agent sessions,
remote URLs/credentials nor Git status. Cached paths are matched to currently
registered repo IDs/paths and joined to current detected sessions; fresh Git
metadata replaces them on the same stream. Read-only instances do not write
this snapshot. A live dev check rendered all 15 repo rows in 39ms from this
snapshot. Fresh uncached discovery is still subject to slow Windows Git/IO;
the earlier live uncached check took 47.5s, and another under contention hit
the diagnostic HTTP deadline. Those fresh reads now continue without blocking
cached rows or optional badge refreshes.

History previews cache by daemon, worktree and explicit branch/tag, render the
cached list immediately and coalesce a background refresh on repo-change or
30-second age. The hash clipping was a 100%-wide button plus graph dot; rows
now flex into the remaining width, and portal resize observation repositions
lazy content. Headless checks hold a refresh pending and assert cached rows
remain visible, fresh reopens avoid requests, hashes fit, and switching still
works. Test fixtures live outside the active UI root to avoid reloading the
user's dev page.

Validation: 224 cache/stream/scheduler/server/dev/Vite checks, three real-Git
checks and two headless browser checks pass. The real tag/branch fixture's
Windows allowance was increased after measured process-start delays exceeded
60s; assertions remain intact and the rerun passed. No production restart or
native installer build was performed for these changes.


### 2026-11-04 explicit launch priority

Command, terminal and app-open POST requests now hold new background Git
inventory, worktree scans, line counts and fetches until the request settles.
The worker receives the foreground request count, including when it starts
during an active request. Overlapping launches keep the hold until all finish;
errors release it through the route's finally block. Existing processes and
interactive read lanes continue running. Command worktree validation uses the
interactive lane so it cannot deadlock behind the background hold.

Launch route completion logs now include path and totalMs. Scheduler and real
worker regressions cover overlapping holds, release and foreground validation.
This does not preempt an already-running Git process or establish a bound on
OS process creation, browser request admission or terminal rendering time.

### 2026-10-30 visible terminal restore priority

Read-only logs showed WebView readiness in 7.139s after installation and 3.737s
after the user restarted. Warm startup may explain the improvement; exact
causality is unconfirmed. Attachment first-output frames took about 200-250ms,
while the repo stream took 52.3s (36 of 39 columns offscreen).

Terminal inventory now starts first and applies independently of ancillary
metadata. Each streamed repo row reconciles live attachments. Running broker
sessions are exempt from transcript-age dormancy, including late matches.
Background restores yield to visible terminal candidates and allow only one
offscreen request in flight. Existing geometry and hold subscriptions remain.

Validation: 157 API/routing tests pass, including three regressions observed
failing first. App.svelte compiles with eight existing warnings. No production
processes restarted; no installer rebuilt.


### 2026-10-30 hook-aware pushes and independent branch badges

needle-web-editor uses .githooks/pre-push to check deployment branches and
remote submodule availability. Treetop imposed a 60s Promise.race timeout
without cancelling Git, then the UI aborted at 90s. A real local hook sleeping
61s reproduced a false failure. Push now waits for Git completion, retains
hook errors/output, and disables the push request HTTP idle/client deadlines.
Pull/stash deadlines remain unchanged.

Recent installed logs showed full needle-web-editor status reads taking
43-55s, with one queued another 20s. Branch counts previously waited for
file/submodule traversal. Ref-only reads now use an independent worker lane
and publish partial branchStatus updates, preserving dirty/session data.
They run on parent ref writes, focused polls and post-mutation priority reads;
ordinary/submodule file churn does not start additional branch queries.
Requests are coalesced and throttled, and older full scans preserve newer
ref-only snapshots. A read-only live worker probe returned dev ahead=0,
behind=0 in 11.7s; Windows process latency remains material.

Validation: slow-hook regression failed before the fix and passed afterward,
including hook rejection and unchanged remote verification. 32 scheduler,
refresh and SSE tests plus 121 watcher/UI characterization tests passed; an
additional real watcher test verified ref flags reset after ordinary edits.
Svelte compiles with eight existing warnings and daemon modules parse.
No production push, daemon restart, installer build or installation was run
for this follow-up. TUI-priority work was separately pushed as 949d63b first.

Terminal launch follow-up: 13:12:50 UTC needle-web-editor create request took
8559ms in the browser, 128ms in the daemon, 8430ms outside the handler. The
socket opened 25ms later; first output arrived 9ms after that. Other cheap
routes simultaneously took seconds outside their handlers. This implicates
request/scheduling contention, not PTY creation, but does not isolate browser
queueing from renderer/native scheduling. The speculative Fetch priority hint was removed after review: it did not
establish or fix the cause. Terminal startup diagnostics now split Resource
Timing into time before request dispatch, request-to-first-byte, download,
and response-to-JS delivery (including body decoding). Missing timing entries
are reported as unavailable, never inferred as zero. The regression test and
TerminalView compilation pass. No extra windows or installer were launched.

Post-install check (14:15 UTC): fresh mesh-baker terminal reached first output
in 3152ms: POST 2859ms, daemon 1429ms, socket open 52ms, then output 228ms
later. Existing needle-web-editor attached/output in 229ms. Resource Timing
was unavailable, so the 1430ms outside-handler portion remains unexplained.
The diagnostic now observes the request directly rather than relying only on
the shared resource timeline, and distinguishes missing from restricted data.
This diagnostic correction is source-only. Ref-only reads bypassed queues
(queue=0) but later took 30s for both treetop and needle-web-editor; separate
lanes do not eliminate underlying Windows Git/process latency.

### 2026-10-30 recurring input latency: preserved helper predates input fix

Read-only process inspection confirmed broker PID 89956 and helper PID 154432
started October 29 at 14:06 local time. The live versioned helper has mtime
October 29 12:49 and SHA256 05A2C3248243346F357C973267F9A49C80FF1397760488AC2ED84252076E2F44.
Its binary lacks the async dispatcher marker; the installed October 30 helper
(SHA256 861F1EAE736BAC238DED98EFB9BADC25F7AB1E1B3817C4598C0511E842A1392B) contains it.
Commit 11a8c4c added the dispatcher at October 29 18:25, after the live helper
started. Preserved handoff therefore kept the old serial command reader: a
slow spawn can still block existing-session keystrokes. Reinstalling the UI
repeatedly cannot replace the helper owning those live ConPTYs.

TestSlowSpawnDoesNotBlockExistingSessionInput passes against the new source.
No live broker/helper was restarted or replaced. Activation requires a
controlled broker renewal once the user is ready to interrupt its sessions;
this finding does not establish that every lag incident is spawn-related.

Since latest install: 39 sampled input-to-output diagnostics, 25 >=500ms,
maximum 9774ms; 27 output-parse completion samples, maximum 440ms. These are
slow-only, cooldown-limited samples, not a latency distribution. Protocol
responses also call sendTerminalInput, so first-output delay is not a pure
keystroke echo measurement. Hidden-window timer throttling explains the
repeated ~59s hidden event-loop diagnostics and is not a foreground freeze.

### 2026-10-30 input lag also occurs without process launches

User confirmed typing delays while staying in one terminal, with no launches.
The old-helper spawn bottleneck therefore cannot explain the full complaint.
Daemon logs also contain repeated broker write-request timeouts. Read-only
probes during this investigation were fast: broker HTTP 1-10ms, daemon health
10-16ms, and daemon-to-broker status round trips 12-27ms. The stall is
intermittent; these samples do not establish where a delayed key waited.

Added a capability-negotiated input probe after sampled binary keystrokes,
limited to one outstanding sample and one per 2s. The daemon fences the prior
write with a status RPC over its existing broker socket, then returns timing.
It sends no extra PTY bytes, records no typed content, and requires no broker
or helper upgrade. It measures processing through the broker, not actual
helper/ConPTY consumption or a verified character echo. Probes are not
replayed. Unsupported daemons leave input unchanged.

Corrected key-event timestamp lifetime: a microtask checkpoint between capture
and xterm listeners could clear it before onData. It now survives the event
dispatch task. Only key-associated input arms first-output timing/probes;
automatic xterm protocol/focus/mouse replies no longer arm the echo clue.
Latency diagnostics include recent sampled transport/broker timing and age.
The sampled-socket test was observed failing before implementation, then
passed with binary-before-probe ordering, rate limiting, ack measurement and
disposal assertions. All 27 API tests pass; TerminalView and daemon parse.
The code is source-only pending an explicit build/install request. No live
process was restarted and the underlying stationary-typing cause remains
unconfirmed.

### 2026-10-30 sampled input trace isolates a remaining main-thread Git stall

Installed tracing recorded input transport round trips of 13203ms and
24423ms while their broker status fences took 25ms and 56ms respectively.
Cheap API routes and native tray requests stalled concurrently. An external
health probe caught the daemon at 1239ms versus broker HTTP at 19ms. This
excludes the preserved helper as the sole explanation for the stationary
typing complaint, but does not individually attribute every delayed key.

An isolated Windows Bun reproduction issued four read-only Git commands:
main-thread execution took 8079ms with a 5939ms timer gap; the same inventory
queries via the Git worker took 13784ms with a maximum timer gap of 39ms.
Thus Windows process creation on the request thread is a demonstrated input
forwarding blocker, despite asynchronous command APIs. Raw Git reads remained
in worktree hover summaries (five parallel commands plus optional per-file
commands), folder stats, folder listings, repo summaries and remote lookup.
History, diff, branch and submodule functions could also spawn on that thread.

These read paths now dispatch through the existing Git worker. On-demand
queries have a bounded separate two-slot lane so slow background status scans
do not starve hover/history reads. No cache/layout/subscription or PTY lifecycle
is changed. Buffer-valued diff content is reconstructed after worker cloning.
The compiled-worker test now frames its JSON result separately from normal
slow-Git logs; the old stdout-only assumption failed when real queries logged
latency. The new responsiveness and lane regressions were observed failing
first. Read-worker responsiveness, history/tag behavior and compiled loading
pass; 175 API/scheduler/server helper checks passed, and the one sandbox-blocked
cmd wrapper check passed with permitted hidden process creation. Binary bytes
are covered by the worker regression. No further app install or restart has
been performed for this fix.

### 2026-10-31 new-terminal visibility gate and log documentation

The reported fresh Treetop Codex column had about 27198ms between its
synthetic source timestamp and terminal record timestamp. Daemon spawn took
1001ms and first output followed 40ms later, so most elapsed time preceded
process creation; the persisted browser trace for that launch was unavailable.
These timestamps do not alone establish whether the remaining wait was mount
gating, browser scheduling, or request queuing.

NewSessionCol still gated mounting on ancestor row-offscreen/col-offscreen
classes as well as its actual geometry, unlike SessionView. A headless test
with a visible column and stale ancestor hints reproduced no spawn request
with the old gate; the corrected viewport-only gate sends one. Its observer
is now authoritative; redundant ancestor class observers were removed. The
initial geometry check rejects display:none elements (whose zero rectangle
otherwise appears near the origin). This is a demonstrated additional startup
bug, not proof it accounts for every millisecond of that reported launch.

Validation: 142 visibility/routing checks, the existing headless focus check,
and a real NewSessionCol browser regression pass. The latter verifies visible
startup with stale hints, no eager offscreen spawn, spawn on reveal, and no
spawn for a display:none panel. Hidden-panel coverage first failed before
the getClientRects guard. NewSessionCol compiles with zero warnings.

Log locations are now collected in CLAUDE.md under Log locations, including
workspace/native/installer paths, UTC dates, fallback daemon logs and broker
descriptor credential handling. No app or broker restart, installer build,
or production terminal creation was performed for this follow-up.

### 2026-10-31 Git queue diagnostics

Installed logs showed readGitText queue waits over 120s and worktree detail
reads taking tens of seconds. Worker records now include request IDs,
readGitText command arrays, lane active/queued counts, queue/run timings and
outcomes. One warning after ten seconds distinguishes queued from running
requests before completion. Dedup emits its first join and an aggregate hit
count at completion using the same request ID. Worker diagnostics pass through
the main daemon logger so workspace daemon.log receives them as well as the
native redirected log. Concurrency limits and lane selection are unchanged.

Validation: nine scheduler checks and two real Git worker checks pass (20
assertions in the real-Git checks), including three identical calls producing
one join record and two merged hits, responsive main-thread timers, and binary
output preservation. Real Git checks required running outside the restricted
Windows sandbox. No build, installation or production restart was performed;
the installed app needs a future rebuild/restart to emit these diagnostics.
Installer follow-up: installing the new-column fix initially failed after
app handoff with EBUSY on the progress window status.json. Recovery correctly
reopened the previous 16:52 build; it was not a successful update. The WPF
ReadAllText reader denied replacement while polling. Progress now publishes
complete snapshots via temp-file rename with bounded sharing-lock retries,
and WPF explicitly opens with ReadWrite/Delete sharing. A hidden Windows
reader-lock regression failed before implementation and passes afterward.
All 21 installer/handoff test cases passed across the suite and a rerun of
the one default-5s timeout with a longer allowance; that isolated rerun took
2.6s. Repackaged only Setup using the existing verified app archive.
Retry 2414de10-f6c0-4e84-a963-75108ba6139c installed build 18:07:10.028Z,
confirmed native WebView readiness at 18:17:09Z. Broker PID 89956 was unchanged
and all 23 previously live terminal IDs retained their exact process IDs.

### 2026-10-31 parallel browser-test Vite cache isolation

CI run 41111811485 passed all 4579 unit tests but failed the Mermaid dynamic
import and NewSessionCol import in the concurrent browser group. Reproduced
the NewSessionCol dynamic-import failure locally with the two affected test
files running together. Focus and lifecycle Vite servers shared the UI root's
default dependency cache; the command-row server also used that cache.
Each server now uses a private temporary cache (or its existing isolated
fixture directory), closes Vite before cleanup, and leaves the dev cache alone.
Focus harnesses also scan their actual component/helper entrypoints rather
than the whole application. No application assertions or behavior changed.

Validation: the reproduced two-test pair passes, then the exact CI four-file
browser command passes all 53 tests concurrently (zero skips, 177.5 seconds).
The nine Git scheduler checks also pass. No app build, installation or daemon
restart was performed.
### 2026-10-31 status-first previews and shared dev backend

Read-only Git Trace2 in needle-web-editor measured a 26.6s recursive status;
the parent untracked traversal was 14ms and submodule inspection dominated.
A separate parent-only status sample took 6.9s. These are individual samples
under load, not a guaranteed latency improvement for every repository.

Status reads now share an in-flight porcelain-v2 snapshot across tooltip and
composite worktree-detail readers, including inside the worker. Fresh mutation
reads invalidate the joinable generation in both threads; no TTL cache was
added. Diagnostics distinguish actual scan versus dispatch time and report
status join counts. Dedicated bounded status/parent-preview slots keep slow
optional diff/history work from consuming all capacity for filenames.

/api/wt-summary?stream=1 sends filenames, then commit lists, then complete
line stats/mtimes. For repositories with .gitmodules, a parent-only status can
publish filenames before the complete recursive scan; submodule dirt remains
in the subsequent complete snapshot. Repositories without .gitmodules avoid
that extra preview subprocess. Empty diff buckets and absent ahead/behind
counts no longer launch unnecessary queries. JSON callers remain compatible,
and the UI accepts older JSON daemons. Stream errors retain shown files, show
an error and allow retry; blank keepalives preserve slow in-flight responses.

Plain bun dev now reuses a healthy writable primary backend for the same
workspace instead of starting another scanner. Named/read-only/temp workspaces
retain their own backend. SUPERGIT_DEV_OWN_DAEMON=1 explicitly enables backend
hot reload; SUPERGIT_DEV_BACKEND_PORT selects a nondefault primary port. A
reused backend is never owned, stopped or restarted by the dev launcher. This
changes the next launcher run, not an already-running dev/production pair.

Validation: 180 stream/client/scheduler/dev tests, all 95 previous Git checks
plus fresh-composite and real-submodule regressions, 51 refresh/server checks,
and a browser regression that holds line counts pending while filenames stay
visible pass. Compiled Git worker loading passes. The final real-submodule
fixture exercises both worker lanes and retains dirty-submodule reporting.
App.svelte compiles with its eight existing warnings; ChangedFilesTooltipBody
compiles without warnings. No app build, installation or production restart
was performed. Full recursive status may still be slow; these changes remove
duplicate work and let parent previews arrive before that work completes.

### 2026-11-01: preserve Codex session models on automatic resume

- Confirmed stale persisted Treetop `codexModel` flags overrode newer CLI model changes during startup and broker snapshot restore.
- Verified installed Codex CLI 0.166.0 in an isolated hidden terminal with a synthetic rollout: global default Sol plus recorded Astra resumed as Astra without a model flag. No turn was sent and no production sessions were touched.
- Automatic UI/background/broker resumes now omit saved launch-model overrides. New sessions still receive the configured selection; explicit header model changes use an in-memory one-shot override consumed on successful spawn. Visual app-server settings remain separate.
- Regression coverage checks stale-model omission, explicit menu choices, broker command normalization, and retained permissions/settings. Existing running sessions are not changed by this source fix.


### 2026-11-02: responsive reminder and command controls

- Live diagnostics: reminder snooze succeeded after 30,985 ms; reminder GETs reached 87,376 ms. Command starts included 8,195 ms total / 87.366 ms daemon handler and 78,759 ms total / 437.909 ms handler. The dominant measured wait is outside the handler (browser/transport queue or callback scheduling); these logs do not distinguish those causes. A direct health probe completed in 62 ms.
- Broker recorded command terminal t_mvxwtu0i_23_1fcb022c stopping at 09:14:44.764Z and exiting at 09:14:45.314Z. No production process was stopped during this investigation.
- Reminder actions now replace the action buttons with an immediate pending notification, reject duplicate clicks, restore actions after failure, and finish on POST success rather than awaiting a follow-up GET.
- New/command terminal Stop now uses the same acknowledged live WebSocket control path as agent sessions (HTTP fallback retained). Failed stops keep the attachment and render a retryable error instead of swallowing failure and clearing local state.
- Verification: 65 unit tests, two headless browser tests including pending Stop/failure/retry, and compilation of all modified Svelte components passed. No build, installation, or restart performed.


### 2026-11-08 typing latency behind terminal packet backlogs

Live read-only diagnostics showed 230-380 KB queued in needle-cloud/needle-web-editor terminal renderers, 100-190 ms parser callbacks, and 15-22 FPS windows. Direct daemon memory/timing routes responded in about 30 ms; stored input-probe samples were 18-37 ms round trip, with 0-9 ms broker time, but some samples were old and do not prove every keystroke was fast. The write queue independently waited for an animation frame after every transport packet, including tiny packets, serializing visible echo behind the backlog. A regression reproduces 31 yields for 31 tiny packets, reduced to two bounded batches after coalescing. Continuations now yield through timer tasks instead of display frames, retaining one in-flight parser batch, immediate idle echo, ordered bytes, cancellation generations and bounded batch size. Sessions/subscriptions are untouched. A small isolated headless Edge page with real xterm, 400 fragmented packets and a simulated 12.5 FPS display painted typed echo in 75 ms. This verifies the queue scenario, not the currently installed app or every source of input latency. No build, installation or production restart was performed.

Typing fix validation follow-up: the persistent browser regression now passes with real xterm and a 1.5-second deadline for a typed echo to reach onRender behind 400 transport packets at simulated low FPS. All 72 queue/hold/focus/reconnect/mount unit checks pass. The existing source-fixture mount test required CRLF normalization on Windows; its assertions were not changed. User requested installer build and installation after validation.

### WebKit dock animation and terminal replay on reveal

The dock scrollport can clip a row while its CSS and SVG animation
timelines keep running. A shared viewport observer removes those
animations from clipped rows while retaining their controls and
geometry. A 60-row WebKit fixture kept all 60 rows at the same
scroll height and reduced running rotations and waves from 60 each
to eight each. The fixture verifies that motion returns on reveal.

An opened Claude terminal retains its parser, scrollback and socket
while its column is out of view, following the existing Codex policy.
Unopened terminals still wait for their lane. Hidden output stays
buffered and WebGL slots remain visibility-managed. Browser checks
cover both resumed and newly opened Claude terminals across reveal.

### Transcript work summaries reuse completed result metadata

Live deltas rebuild the active work projection and its clock refreshes time
estimates. Preserve the normalized result block when pairing an unnamed result
with its tool. Cache the extracted wall time and artifact paths by result block
so updating the transcript does not scan completed stdout again. A new result
snapshot invalidates both values. The cache keeps neither a second copy of the
output nor a reference that extends the lifetime of the result.

Nested tool calls now keep the same projected block identities during summary
updates. The existing command preview and media caches can reuse their work,
and file-edit inference is cached on the same immutable snapshots. Process
pairing and log ownership reuse small result metadata, while read and search
previews share output accounting. Artifact merges skip trimming already
normalized accumulated previews, which previously copied progressively larger
strings when several commands read the same file.

### macOS startup after broker PID reuse

Broker discovery on macOS now checks the recorded PID's executable and
start time when the authenticated status endpoint is unreachable. After a
reboot or PID reuse, a different executable started after the descriptor
was published cannot be its broker. Startup can recover under the existing
workspace lock while retaining the refusal for an unresponsive possible
broker.

### Terminal dock updates and shell inventory on resume

The dock needs the recent-I/O state of each terminal. Its normal view now
updates on activity transitions, while the I/O debug view can still opt into
throughput samples. All terminals continue reporting activity and counters on
their existing cadence.

The shell picker reads the header and command preview from one snapshot per
changed file and caps concurrent reads. A current filesystem stat validates
each cached snapshot, so resume still picks up new, edited, and removed
shell logs.

After reporting sustained renderer pressure, the animation-frame sampler
waits until two fresh sample windows can produce the next report. Event-loop
stall tracking continues during the report cooldown.

## 2026-12-18: activity-tail allocation amplification

The installed HTTP daemon PID 25120 used roughly 20-22 GiB RSS. Its normalized
session cache was only 3.8 MB (27 entries), eight terminals were live, and
recording was disabled. Diagnostic GC freed external memory but barely changed
RSS. Windows reported about 28 GiB committed private memory versus 7 MiB mapped.

A separate-process reproduction of the activity watcher's repeated
(partial + chunk).split(newline) raised RSS by 280 MiB for a 5.44 MiB incomplete
record in 64 KiB pieces. A bounded 64 MiB scan of the real Modeler history found
a 5.60 MiB complete row and a partial row already 10.90 MiB long. Startup state
recovery streams full histories through this accumulator. The ordinary bounded
transcript parser separately stayed at 129-136 MB. This establishes a concrete
amplification path, not proof that it accounts for all native allocations.

Activity records now use bounded fragments (256 Ki characters), discard oversized
payloads until newline, and preserve canonical oversized Codex lifecycle markers.
Catch-up reads are capped at 1 MiB and continue until caught up, preserving UTF-8
boundaries. The revised reader handled a 16 MiB partial row with 0.17 MiB extra
RSS. All 27 activity tests pass, including turn boundaries, large completions,
truncation and UTF-8 splits. Transcript history is unaffected. No build,
installation, production restart or terminal interruption was performed.
