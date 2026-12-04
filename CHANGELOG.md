# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-05

### Added
- AGENTS.md (with CLAUDE.md pointing to it), CONTRIBUTING.md, CONTRIBUTORS.md, CODE_OF_CONDUCT.md, SECURITY.md, RELEASING.md and a pull request template.

### Changed
- The project is now called AI IDE. The executables are `ai-ide` and `ai-ide.exe`, and release archives are named `ai-ide-<version>-<platform>`. The data folder for new installs is `AI-IDE` on Windows and `ai-ide` on Linux; an existing `ClaudeCodeIDE` or `claude-code-ide` folder keeps being used, so upgrading keeps your chats.
- A fresh install starts empty. The sample chats, and the sample repositories under *Shipped* and *In progress*, appear only in demo mode, which you turn on with `--demo`, `DEMO=1` or the Settings switch. Turning demo mode off, or starting without it, removes them and leaves your own chats alone.
- The page follows the Nexxus Drako Multimedia design system: black, maroon and gold, Orbitron headings and Exo 2 text (both bundled, so the page loads no outside fonts), a gold focus ring, and flat colour with no gradients or shadows. Success is shown in blue instead of green, so it stays distinct from danger for colour-blind people.
- The licence is stated as GPL-3.0-or-later in `package.json` and the README, matching the LICENSE file's terms.

### Fixed
- Bundling and building the executable from a Windows checkout with CRLF line endings. A `.gitattributes` now checks text files out with LF on every OS.

## [0.1.0] - 2026-12-04

The first release: a browser workspace for running many Claude Code chats at once and keeping them safe while they run. It has no npm dependencies and is also built as a single executable for Linux (x64) and Windows (x64).

### Added

#### Chats
- Each message runs as a `claude -p` turn in the chat's folder or worktree and resumes the same session. Tool calls show as step groups, edits as diffs, and usage feeds a context bar.
- A session list grouped into Pinned, Waiting on you, Active, Stale, Chats and Recently closed, with tabs, a command palette (⌘/Ctrl+K), a triage inbox (⌘/Ctrl+J), find in chat, tags, archive and a phone layout.
- Replies stream live as Claude writes. A message sent while Claude works steers the running turn.
- Fork a chat, rewind the chat and/or its files to any message, and export a chat as Markdown.
- Mode, model and effort for each chat. Plan-first mode shows the plan in a card to approve.
- A to-do list, subagent cards and a capabilities panel listing tools, MCP servers, slash commands and skills.
- Images by paste, drop or attach, and dictation from the composer.
- Saved prompts with `/`, and a per-chat persona: extra instructions, an output style and custom subagents.
- Import chats from the Claude Code CLI's history.
- A built-in terminal, a file viewer, a preview pane for dev servers, and open in editor (VS Code, Cursor, Windsurf, Zed, JetBrains or a URL template).
- Prompt Miner insight cards and inline suggestions after each turn.

#### Approvals and safety
- Approvals in the chat: Allow, Allow and remember, Deny, and Deny and say why.
- A git snapshot of the repository before each turn, which leaves the branch, index and stash untouched.
- A watchdog for long, busy or repeating turns, a per-chat spend limit and a daily budget.
- A secret scanner on Claude's edits and on commit, push and merge. Exports and share links are redacted.
- Protected paths: Claude must ask before editing them, and unattended turns may not edit them at all.
- Stop everything: one button stops every turn, setup and check, and pauses schedules, batches and queues.
- An unattended profile with its own permission mode and deny list, and an approval timeout.
- A claim checker, which shows whether the tests or build Claude says passed were actually run in that turn.
- Rules from corrections: commands you keep denying or allowing, and messages that correct Claude, are offered as permission rules or CLAUDE.md lines.

#### Worktrees, git and shipping
- A worktree per chat, with a setup recipe per repository. Merge and Remove never drop commits.
- Diff, Commit, Push and Open PR from the right rail.
- Sync with the base branch. A conflict stays in the worktree, and "Ask Claude to resolve" hands it to Claude.
- Overlap warnings when chats in one repository edit the same files.
- Checks after each turn that changes files. Merge asks you to confirm when checks fail or are stale, chats overlap, the diff likely contains secrets or touches protected paths, or a second look found blocking problems.
- Ship: Claude drafts the PR, then the IDE pushes, opens it with `gh` and follows its checks and review comments.
- Split a branch into topic commits or stacked PRs, with a snapshot first and Undo.
- Wrap-up: the state of every chat worktree in one dialog, with actions for several at once.

#### Review
- Review changes since the chat started or since any message, revert by hunk or file, and comment on diff lines for Claude.
- Second look: another model reviews the changes before you merge.
- Compare models, or best of N: one message to 2–4 chats in separate worktrees, ranked by a judge model.
- Preview screenshots sent to Claude, on demand or after each turn that changes front-end files.

#### Repeatable work
- A batch launcher: paste a checklist and get one chat per task.
- Chats from GitHub issues.
- Scheduled chats: hourly, daily, weekdays or weekly.
- A server-side follow-up queue: send a message after this turn or after checks pass.
- Playbooks: saved steps that wait for the turn before them, for checks to pass, or for you.
- Chats that start when another chat finishes or is merged.
- Send a reply, change, log or selection to another chat.

#### Away from the desk
- Alerts to ntfy, Slack, Discord or any webhook, with quiet hours.
- An installable app with Web Push notifications.
- Approve from your phone with one-time links. Allow for anything that runs or writes opens a page showing the exact command or change.
- A "Since you left" summary and unread markers.
- Read-only share links that expire and can be revoked.

#### Settings and insight
- A Settings page for every option, the account the CLI uses, and a subscription usage meter.
- An editor for Claude Code files: CLAUDE.md, permission rules, hooks and MCP servers.
- A spend chart and a results report (merged chats, cost per merged chat, claims held, watchdog reasons, denied commands).
- A setup check (Doctor) for the CLI, sign-in, git, Git Bash, the data folder and the port.

#### Executables
- Single executables for Linux (x64) and Windows (x64), built with Node's single executable applications. Options: `--port`, `--host`, `--data-dir`, `--claude`, `--demo`, `--open`/`--no-open`, `--version`.
- Windows support: npm `.cmd` shims, Git Bash for the terminal, process-tree stops and 8.3 short paths.

### Security
- Optional password login (scrypt hash, HttpOnly SameSite=Strict cookie, throttled guessing). The server refuses to listen on a network address without a password.
- A Host allowlist against DNS rebinding. Writes must be JSON from the IDE's own origin.
- Approval links and share links are the only pages that work without logging in, and only a hash of each link's token is stored.

[Unreleased]: https://github.com/NexxusDrakoMultimedia/AI-IDE/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/NexxusDrakoMultimedia/AI-IDE/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/NexxusDrakoMultimedia/AI-IDE/releases/tag/v0.1.0
