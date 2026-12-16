# Changelog

## Unreleased

### Added

- Activity recaps with links to the projects and sessions they summarize.
- Active work tracking with daily history.
- Optional timelapse recording on Windows.
- Agents connected over MCP can read or subscribe to terminal output you explicitly share.
- Transcript file links open at the referenced location in your chosen editor.
- Local Markdown images render inline in session transcripts.

### Changed

- Improved session recovery after a restart, with progress shown while work resumes.
- Change supported Codex CLI session settings from the model pill while preserving the conversation and composer draft.

### Fixed

- Returning to a project restores your place in its session row.

## 0.1.8-15 – 2026-10-30 – Faster Git and terminal work

### Added

- Session vines now include flowering plants and woodland trees.

### Changed

- Commit and tag previews reopen faster.
- Terminal typing stays responsive while repositories load and Git status refreshes.
- Push and pull show their results sooner.
- Pushes give Git hooks time to finish.
- Visible terminals restore first when Treetop starts.

### Fixed

- Fixed opening project folders in Windows Explorer.
- Fixed opening Replay Lab at the root URL when running it as a standalone app.

## 0.1.7-14 – 2026-10-29 – Codex approvals and activity

### Changed

- New Codex CLI sessions default to automatic approval review unless you’ve chosen a reviewer.
- Worktree status refreshes keep the dashboard responsive while you work.

### Fixed

- Fixed stale Codex activity indicators in the session dock.

## 0.1.6-13 – 2026-10-29 – Reminder snooze label

### Fixed

- Fixed the eight-hour reminder snooze action displaying a two-hour label.

## 0.1.4-11 – 2026-10-29 – macOS setup and terminal improvements

### Added

- macOS setup disk image.
- Eight-hour reminder snooze.
- The MCP messaging tools can stage drafts or send messages explicitly in native and CLI agent sessions.

### Changed

- Running terminal sessions are more reliably preserved during updates.
- Improved terminal typing responsiveness while reopening sessions.
- The session sidebar shows rounded token totals.

### Fixed

- Fixed stopping live agent sessions from the visual transcript.

## 0.1.3-9 – 2026-10-26 – Reminder snooze and the Treetop website

### Added

- Two-hour snooze action in reminder notifications.
- Launched the redesigned [Treetop website](https://treetop-ai.com) with installer downloads.

### Changed

- The startup screen stays up until the project list is ready, with a ten-second limit.
- The macOS menu bar icon follows the system’s light and dark styling.

## 0.1.2-8 – 2026-10-26 – Persistent desktop sessions and Codex subagents

### Added

- Running desktop sessions can stay alive when you close and reopen Treetop.
- Codex sessions show when an approval is pending.
- Codex subagent runs can be opened from their parent session, and their token usage rolls up into the parent.
- Transcripts render diagrams, citations, and inline tool images.
- Diff previews show image changes and the full contents of rewritten or deleted files.
- MCP clients can navigate the workspace, read selected transcript ranges, stage messages, and control saved commands.
- Startup screen and a fresh app icon.

### Changed

- The Windows installer checks that the updated app opens and preserves running terminal sessions through updates and rollback.
- The desktop app stays available in the tray or menu bar after the last window closes.

### Fixed

- Terminals reconnect automatically after a connection drops.

## 0.1.1-6 – 2026-10-15 – MCP, reminders, and Replay Lab

### Added

- Treetop has its own MCP server, so your agents can work with projects, commands, sessions, and reminders.
- Persistent project and session reminders with an Inbox history.
- Control Treetop with your voice: navigate, add notes, and send messages to the focused session.
- Workspace search.
- Codex visual sessions surface pending questions and approvals alongside live turns.
- Visual transcripts show files the agent read or changed, generated assets, and token usage.
- Replay Lab to open Codex and Claude JSONL logs, play back sessions, and inspect token usage and estimated costs.

### Changed

- Improved Windows display scaling and restored typing focus when returning to the desktop app.

## 0.1.0-3 – 2026-06-29 – Visual Codex sessions

### Added

- Visual Codex sessions with model controls, image attachments, message queuing, and steering during a turn. Opt in to try them.
- Visual transcripts group agent work and show inline file links, diffs, and image thumbnails.
- Drop workspace notes into the visual composer to include their context in a message.
- In-app Settings dialog for appearance, terminals, and sounds.
- Stargaze sticker pack.
- Vines grow between your open sessions.

### Changed

- Improved dashboard responsiveness when loading many repositories and showing long transcripts.

### Fixed

- Kept background terminals connected and restored terminal copy-on-select and multiline paste.
- Fixed stale Git status badges, including changes inside submodules.

## 0.1.0-2 – 2026-06-08 – Treetop for macOS and Windows

### Added

- Treetop is here for Apple silicon Macs and Windows, with installers for both.
- Jungle sticker artwork and tabs for switching sticker packs.
- Jump to any repository from the Projects menu.

### Changed

- Introduced the Treetop name and tree mark.

## 2026-06-07 – Remote workspaces

### Added

- Connect a remote workspace over SSH and browse its repositories and worktrees alongside local projects.
- Add folders and open shells or agent sessions on a connected machine from the same dashboard.
- Manage remote connections with reconnect and diagnostic controls.
- Merge diverged copies of a shared session when importing it from another machine.

## 2026-05-29 – Windows desktop, stickers, and shell recovery

### Added

- Windows desktop app with app-icon badges for sessions that need attention.
- Emoji stickers for project and worktree notes, with multiple sizes and drag placement.
- After a restart, saved shell cards offer **Resume** with the shell’s initial command ready at the prompt.
- Saved project commands can run in embedded terminals and surface detected server URLs.
- Agent usage estimates, including weekly pace and sessions with the highest token usage.
- Guided walkthrough for the dashboard, notes, and stickers.

## 2026-05-23 – Notes and session sharing

### Added

- Draggable sticky notes on repositories and worktrees, with pinned links and attachments.
- Sidebar session dock with previews of recent activity.
- Support for opening folders without a Git repository.
- Local session sharing with an accept-or-decline prompt and support for resuming imported conversations against a local checkout.
- File browser for projects.
- macOS desktop app.

## 2026-05-13 – Worktree dashboard and embedded terminals

### Added

- All your repositories in one workspace, with live branch and worktree status.
- Create worktrees from the dashboard.
- Commit history with staged and unstaged diffs.
- Shortcuts to open a project in an editor.
- See your Claude Code and Codex sessions grouped by worktree, with live transcripts side by side.
- Embedded agent terminals and shells, with reattachment to live sessions after a dashboard reload.
- Zen mode for focusing on one project.
