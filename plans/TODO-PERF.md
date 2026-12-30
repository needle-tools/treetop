# Treetop responsiveness

Test the work a reader sees on both macOS Electrobun engines. Use isolated
workspaces and local replay. Keep transcripts, commands, captures and profiles
out of the repository. Record aggregate evidence in [perf-goal.json](perf-goal.json).

## Workloads

- [x] Run WebKit and bundled Chromium. Check renderer identity at runtime.
- [x] Compare large on-disk Claude scans for result parity, peak memory,
  event-loop stalls, append and replacement behavior. Preserve the immediate
  tail preview and eventual exact counts.
- [x] Replay real Codex RPC notifications through the live event stream.
  Keep transcript rendering separate. Label synthetic deltas and omissions.
- [x] Drive 50 visual sessions with Codex notifications, Claude file appends
  and 100 notes. Jump between rows, edit a note and return to the first turn.
- [x] Repeat with both agents in terminal and visual modes. Check input echo,
  scrollback, resizing, hold sockets, reattachment and final content.
- [x] Repeat scrolling under mixed load with a local note snapshot, including
  stickers, links, images, text attachments and extra-long synthetic notes.
  Check image loads and verify that long notes retain their height and
  internal reading position across a round trip through the viewport.
- [x] Time Zen entry, switching and exit during streaming. Check dashboard
  position, note geometry and terminal continuity.
- [x] Measure continuous scrolling through busy rows, reversal, and scrolling
  within a long transcript. Track frames during motion and time to usable
  content after stopping. Exercise the dock, its labels and hover previews.

## Work to verify

- [x] Bound note reads and separate portable storage and note shapes from
  dashboard integration. Keep mentions, anchors and persistence explicit.
- [x] Replace touched source-text tests with behavior and browser coverage.
- [x] Remove repeated shell parsing from lane changes and live work summaries.
- [x] Verify automatic follow in app-server and transcript views separately.
  Exercise long tool output, nested Markdown replacement, turn completion,
  handoff, wheel and keyboard pause, and resume at the bottom. Both native
  engines ended both live recordings with zero distance to the bottom.
- [x] Record frame and interaction times alongside readiness, final content
  and missing samples. A fast switch to an empty row is a failure.
- [x] Skip passing rows during flings, including slow frames. Keep hold
  sockets connected and deliver fresh output when returning. Spread xterm
  renderer switches across quiet frames. In the 50-session replay WebKit
  opened 4 terminals instead of 17 and Chromium opened 4 instead of 23.
  Both retained 25 sockets and showed the final streamed update.
- [x] Trace the repeatable Chromium pause midway through the dashboard.
  Compositor commit waited during image decoding. Asynchronous sticker
  crops kept grid positions and cut the longest measured scroll call from
  1449 ms to 25 ms between untraced runs. The browser test
  now scrolls past 38 stickers, including a large AVIF sheet.
- [x] Check time to populated rows at each stop. Reject the shared reveal
  budget that delayed WebKit by up to 347 ms. Keep immediate reveals once
  displacement settles.
- [x] Measure editing a long note while images load and output streams.
  A 40-input replay exposed a 9943 px editor. Native field sizing removed
  all 40 synchronous measurements in both engines. Matching the reader's
  50vh limit kept the editor at 400 px. Both engines started at the end of
  the draft, kept focus and the caret through all edits, and closed on Escape.
  The editor still grows and shrinks for short drafts.
- [x] Keep a slow peer or send indicator from delaying a newly visible
  transcript. For 50 registered sources with a 250 ms artificial delay,
  the local poll delivered in under 1 ms in all ten simulated trials.
- [x] Skip transcript reads during flings. On the same Chromium trip
  through 50 sessions and 250 notes, batch calls fell from 22 to 4.
  Neither browser requested any passing row outside the stop margins.
  Verify the next Claude message on landing and keep all 25 sockets.
- [x] Check what a reader sees during the fling itself. Skipping full
  reads left both cells empty in 45 Chromium samples. With a cached
  exchange or an indexed prompt, all 45 samples showed text in each
  engine. Slowing to 16 px per frame showed the full Claude transcript
  with 590 px left to scroll. No passing row outside the stop margins
  requested a file. The preview does not enter the live message history.
- [x] Compare cold reads on 22 copied histories totaling 606 MB. All
  5,000 returned messages matched, including full bodies and message
  hashes. Test overlapping reads, replacements, unterminated records
  and multibyte characters split across writes on both read paths.
- [x] Replay 49 MB and 53 MB of accumulated writes. Read appends in
  1 MiB chunks and yield between records. The largest daemon timer
  gap in four paired catch-ups fell from 3,450 ms to 56 ms. Overall
  catch-up time varied, with a slowdown in one Codex trial.
- [x] Share the parsing budget across simultaneous readers. Bound cold
  readers per batch without delaying cached sessions. Three pairs of
  50-file runs reduced the median worst timer gap during open from
  256 to 24 ms. Median peak RSS fell from 353 to 231 MiB. Each run
  verified 60,000 returned texts after reconstructing the rolling windows.
- [x] Reposition notes after a frame longer than the row transition.
  Test a 600 ms frame and overlapping resize and transition callbacks.
- [x] Combine streamed text by conversation in a catch-up burst. The
  50-thread synthetic case delivered all 75,000 characters in 50 text
  callbacks instead of 25,000. Keep item boundaries and daemon-wide
  event order. The single-thread trial showed no speedup.
- [x] Size the dock backdrop from its scroll area and skip clipped label
  transitions. In the 60-session dock, Chromium read 1 row instead of 121.
  WebKit stopped starting 208 clipped transitions. Both engines still ran
  32 visible transitions and kept labels clickable.
- [x] Measure pointer entry to readable session titles separately from
  completion of the sidebar animation. With 160 sessions and 54 repository
  rows, a stable scrollport and one reveal reduced median title latency
  from 153.5 to 78.5 ms on WebKit and 86 to 21.5 ms on Chromium. Closing
  released clicks immediately. These browser runs isolate the sidebar.
- [x] Reproduce the intermittent landing error. A sticker in flight
  could feed its temporary position back into every row below it. The
  controlled case moved the following row by 5,031 px before the fix and
  less than 1 px afterwards. Check the paper footprint independently of
  the animation and preserve nested checklist scroll through a round trip.
- [x] Compare 50 independent large histories, split evenly between Claude
  and Codex. All 15,835 returned messages matched across the reader change.
  Mean peak memory in the two measured native-runtime pairs fell from 979
  to 641 MiB. Median batch time across four pairs stayed around 3.8 s.
- [x] Verify delayed compaction counts after a later message and after 20
  intervening messages and a remount. Compare patched history with a fresh
  parse, including the usage records.
- [x] Withhold a full transcript when there is no indexed prompt or retained
  history. Verify a bounded text preview and its replacement on both
  browser engines. The preview appeared after 158 ms in Chromium and
  378 ms in WebKit. It never entered transcript or app-server history.
- [x] Repeat dashboard refresh while typing in the one-repository browser
  fixture. Chromium passed stream recovery, explicit and periodic refresh.
- [x] Restore reading position after cancelling a note edit. Escape
  returned the reader to 2,867 px inside a checklist on both engines.
  Browser keyboard input also kept the final caret within 1 px of the
  bottom through wrapping and inserted newlines.
- [x] Reduce repeated compositor work from overlapping rotated notes.
  In the same window, the median of warm trip p95s went from 42 to 21 ms
  on WebKit and 21.5 to 17 ms on CEF. CEF layerization time per 128 frames
  fell from 1,337 to 502 ms. Only the outer notes layer gets a hint.
- [x] Verify first-visit reading with no indexed prompt. Looking behind
  tool-only bursts increased coverage from 38 to 50 out of 50 file tails.
  The existing 38 excerpts matched exactly. Only an empty first read can
  trigger a second, bounded 512 KiB window.
- [x] Check file previews on native flings. Starting the bounded request
  earlier moved CEF from 38 to 91 readable row pairs out of 91. WebKit
  stayed at 91. Full reads and terminal attachment kept the smaller margin.
- [x] Remove indexed prompts from live Codex panes too. For a passing row
  with no other text, sample the latest buffered assistant message without
  draining the replay buffer. CEF went from 44 to 91 readable pairs out
  of 91 on the first two trips. Keep reasoning, tool output and superseded
  items out of this preview.
- [x] Run repeated two-way flings with no indexed prompts, 25 agent
  panes and 25 streaming terminals. Across 23 WebKit and 44 CEF round
  trips the median trip p95 was 20 and 17 ms respectively. The longest
  frames were 94 and 26 ms. All landings, socket counts and checklist
  positions matched. WebKit showed content in 1,057 of 1,057 sampled
  pairs and CEF in 2,022 of 2,023. These were component trials with
  real file tails and simulated deltas and terminal output.
- [x] Reproduce return-trip blanks under a delayed preview refresh.
  Keep the last bounded excerpt until the refresh arrives. Clear it on
  source change and let full history replace the preview on landing.
- [x] Trace retention after repeated remounts. The Svelte 5.55.5
  development runtime collected diagnostics into a different set from
  the one it cleared. A temporary Bun patch released that set.
  The shared Markdown renderer also retained every previous transcript
  via per-mount callbacks. Configure the parser once, independently of
  component lifetimes. Notes no longer modify the global Markdown parser.
  CEF retained zero detached lists or composers after 4, 12 and 20 trips,
  compared with 31 of each in an earlier heap snapshot. Listener counts
  held at 4,777 from trip 12 through 20. WebKit released all eight
  intervening lists in ten mounts but kept the first and the active one.
- [x] Reuse unchanged disk previews after checking agent, file identity,
  size, modification and change time. Across five pairs of sequential
  reads of 50 real tails the median total went from 364 to 6.1 ms. All
  250 revalidated excerpts matched. Changed files still require parsing.
- [x] Check the notes module boundary. Note data types are separate from
  the dashboard. The editor still imports API routing, mention providers,
  chat previews and attachment components. Extracting it would require
  passing those dependencies in or moving them with the editor.
- [x] Compare preview ranges in both orders on CEF. With the index
  disabled the first trip showed 28 and 25 of 45 sampled pairs at
  2,400 px and all 45 twice at 9,600 px. The wider range completed 20
  previews before the first scroll instead of five, then needed 143–144
  reads over three trips instead of 181. Limit this to low-priority
  text previews. Do not expand full file reads or terminal attachment.
- [x] Repeat eight trips per engine with low-priority previews. Both
  showed all 367 pairs, held 25 sockets and preserved scroll positions.
  The median trip p95 was 20 ms on WebKit and 17 ms on CEF. WebKit
  still reached 128 ms, while CEF peaked at 25 ms. Host load fell
  during these runs, so compare ranges using the paired runs above.
- [x] Remove the Svelte runtime patch. With stock 5.63.1, both browser
  engines passed the detached transcript collection check. Use delegated
  handlers for note controls. Three papers went from 27 direct click,
  double-click and mouse-down registrations to zero. Check the attachment
  dialog outside the app root, keyboard dismissal, undo and Zen spacing.
- [x] Check sessions without complete visible text in the last 512 KiB.
  Widen an empty preview once more to 2 MiB. Keep a complete row starting
  at the read boundary. Skip partial leading records in bounded space
  when their prefix cannot contribute to parser state.
- [x] Mix a command stream with a live assistant reply. Chromium showed
  content in 34 of 45 sampled row pairs before the change. Both engines
  showed all 45 after it. Use the actual turn status when no reply exists.
  Keep tool output and reasoning out of these excerpts.
- [x] Verify dashboard recovery, resume and explicit and periodic refresh
  while typing with 50 independent poll registrations. Both browsers
  delivered every key and every expected revision to the right source.
- [x] Restore an indexed read pane and hold the first batch past the
  ten-second idle transition. Fail that request and require an assistant
  reply in the full transcript without input. Both browsers passed with
  the packaged UI. A prompt alone counts only as a populated preview.
- [x] Verify daily totals and the index after independent log appends.
  Shared scans and incremental counts reduced four warm updates on a
  46 MB copy from 253–430 ms to 1–3 ms with identical counts.

## Remaining problems

- [ ] Eliminate whole-dashboard paint gaps during native scrolling. A
  dark dashboard recording had six nearly empty intervals over 100 ms.
  The longest lasted 728 ms with the toolbar still visible. Check recorded
  frames independently of in-page animation callbacks. The video check
  excludes the toolbar and narrow margins and can miss partially blank
  panes. Keep the per-pane reply checks too.
- [ ] Measure queued live history reads after cancelling abandoned reads
  and reducing preference traffic. A successful response took 28.3 s,
  including 1.9 s measured by the server. Check both the time to the
  first visible reply and whether the composer covers pending history.

- [ ] Measure time to visible replies across every cold stop in the native
  dashboard while reads queue. Keep forced-refresh stress separate from
  passive reading. Sample presented frames as well as DOM geometry.
  The earlier 45/45 result only established presence of content. A single
  indexed prompt could pass even if the body never arrived.
  Under contention both engines again showed 45 populated pairs, but only
  21 of 22 WebKit and 20 of 22 Chromium transcript samples had replies
  intersecting the viewport. Separate clipping from delayed data on misses.
  WebKit reached a 1,094 ms frame gap and timed out after scrolling.
  Chromium peaked at 100 ms. Empty page controls reached 316 and 17 ms
  in separate runs. Treat these as diagnostics under varying host load.

- [ ] Reproduce cold startup with simultaneous usage scans and Git work
  in an isolated large workspace. On macOS with Electrobun 2.0.8 the
  WebView signaled ready after 8.7 s, but a subsequent health request
  took 10.6 s. A broker lease failed and reconnected to the same process.
  Daily usage cache misses took up to 83 s elapsed. Separate queue time,
  main-thread stalls and disk contention before attributing the timeout.
  A later loaded startup needed more than 10 s for the isolated daemon.
  Both packaged browser checks passed, but the native controller hit
  the broker's 1 MiB send backlog twice and reconnected. Session counts
  held and the next lease renewed. Git reads spent up to 13.2 s queued
  and a health check still took 3.7 s over two minutes after launch.
  Reproduce with concurrent terminal output and a busy Git inventory.

- [ ] Recheck the upgraded renderer in packaged WebKit and CEF. The
  250-note browser runs retained 25 terminal connections. WebKit took
  440–537 ms to show the returning cold excerpt in the last three runs,
  versus 36–47 ms on Chromium. Separate automation time from paint time.
- [ ] Make first visits readable while the machine is saturated. Two CEF
  trials under different host loads showed content in 33 and 27 of 45
  first-trip pairs, then all 966 and 506 repeat samples. Median trip p95
  reached 25 and 35.5 ms, maxima 91 and 143 ms. In another trial the dev
  fixture had 22 of 25 sockets at 45 seconds. Separate development module
  compilation, file service delays and frame scheduling.
  Before widening the preview range, eight trips showed 367 pairs on
  WebKit and 335 on CEF. CEF showed 14 of 45 on the first trip and 321
  of 322 thereafter.
  Median trip p95 was 28.5 ms on WebKit and 24.5 ms on CEF. Worst gaps
  were 141 and 58 ms. Both kept 25 sockets and exact reading positions.
- [ ] Trace the original 3,066 ms CEF pause if it recurs. It did not repeat
  on the quieter host. One untraced first trip hit 192 ms, while a traced
  one had a 164 ms worker image decode and a 42 ms maximum frame. Those
  measurements do not establish the cause of the earlier stall.
- [ ] Shorten cold reads further. The slowest Codex history took 4,468 ms
  on a heavily loaded host. Measure individual large records and the
  combined effect of several cold rows on the daemon and input latency.
  A 60 MB compaction record appeared in the latest profile. On 50 large
  histories the bounded discard reduced peak RSS in both pairs, with
  9,393 identical messages. Timing varied and the worst timer gap reached
  129 ms. Preserve validation and state for complete compaction records.
- [ ] Reduce total time to open a large batch while keeping short
  event-loop gaps. Median elapsed time for the 50 cold sources rose from
  256 to 436 ms in the generated case. On large independent histories
  the lighter reader still had 15–16 ms p95 gaps on a 5 ms timer.
- [ ] Investigate WebKit scroll stalls under contention. In the 250-note
  component rerun, p95 reached 791 ms and the longest gap was 1,864 ms.
  All 45 samples showed text. In three visible native trips with tiled
  paper, WebKit p95 was 80–102 ms and CEF p95 was 26–27 ms. Each trip
  kept 25 sockets and showed content in all 46 sampled row pairs. The
  headless paint improvement was inconsistent in the native window.
- [ ] Reduce long frames during streaming, scrolling and dock hover. In
  the paired 50-session, 250-note replay, WebKit p95 fell from 426 to 93 ms
  and Chromium from 224 to 118 ms. Worst gaps were still 576 and 217 ms
  respectively. The dock took up to 641 and 355 ms to show labels. Compare
  repeats under similar load and separate label layout from session catch-up.
  An earlier Chromium experiment also stalled twice for over 30 seconds.
  The cause of those two outliers is unconfirmed.
- [ ] Reproduce the failed WebKit startup under load (no columns at 31.5 s)
  and the Chromium stop without both a transcript and a terminal at 1.5 s.
  Both completed capped-editor trials on each engine retained 25 sockets
  and ended on the expected message. Including typing, the longest frame
  gaps were 692–902 ms in WebKit and 414–743 ms in Chromium.
- [ ] Eliminate missed visual and terminal readiness deadlines. All six Zen
  exits restored the target row on each engine, but the longer WebKit trial
  missed two input echoes and reported a ResizeObserver warning.
- [ ] Repeat full-dashboard refresh during typing in both native engines
  with 50 active sessions, including recovery from a disconnected stream.
- [ ] Reduce the time to the next frame while typing. The synchronous
  work took at most 2.4 ms per edit across capped runs, but time to
  the next frame was 76–80 ms p95 on Chromium and 172–209 ms on WebKit.
  Check focus, wrapping and reading position through history prepends and
  Zen changes with wheel input.
- [ ] Extend the minute-long mixed runs to a sustained soak with independent
  Codex histories. Track memory, listeners, pending work and input delay.
  Distinguish recorded RPCs from simulated deltas and ANSI terminal output.
