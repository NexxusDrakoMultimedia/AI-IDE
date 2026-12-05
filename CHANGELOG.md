# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A failed Resend last message now leaves your half-written message exactly as it was, instead of putting the prompt it could not send above it. The prompt is still in your history on Up.

## [0.3.0] - 2026-12-05

### Added

- Tamper-evident audit log and a device list: logins and failed logins, logouts, share links made or revoked, approvals decided (including from a notification link), settings changes (names only) and Stop everything are written to `audit.jsonl` in the data folder, each record hashed with the one before so any edit or removal is found. Settings, Server shows the recent events with a Verify button, and the devices that are signed in, each with a Revoke button. A login from an address that has not logged in before sends an alert. Passwords and tokens are never recorded.
- Resume repair: when Claude’s saved session for a chat has gone missing, the chat now shows a recovery card instead of a raw error. Continue with a summary starts a fresh session with a short, size-capped briefing built from the chat’s transcript (credentials removed), or Try again unchanged sends your message again. Your folder and transcript are never touched, and the setup check lists chats whose session file is gone.
- Per-chat MCP allow-list: choose which configured MCP servers a chat may use (the “MCP servers” button in the chat bar), and set a default for unattended runs in Settings. Only the allowed servers are loaded, from a private temporary config that is removed when the turn ends, with `--strict-mcp-config`. If an allowed server fails to start, the chat shows a card instead of carrying on quietly. The default is still every server.
- Leftover worktree finder: Settings → Server lists worktrees and ide/ branches that no chat owns, with the last commit, how far ahead or behind, uncommitted files and size. Adopt starts a chat in one, Archive keeps its commits and any uncommitted files under a ref in the repository before removing it, and Delete only works when it is clean and already merged. The setup check mentions how many there are.
- Undo merge: every merge from a chat’s worktree now takes a snapshot of the main checkout and notes where the branch was, and an Undo merge button puts the branch back. Uncommitted changes in the main checkout are kept (the undo stops and says so if they overlap files the merge changed). If the branch has moved on since, it asks first and then adds a commit that reverses the merge instead. A new setting, “Run the checks on the merged result before merging”, tries the merge in a temporary copy, runs your checks there and warns in the merge confirmation if they fail.
- Screen-reader and reduced-motion pass: turn done, approval needed and error announcements through polite and assertive live regions, toasts with `status` and `alert` roles (errors also say "Error" in words), labelled icon-only buttons, modal dialogs that return focus when closed, and no animation when your system asks for reduced motion.
- Long chats stay smooth: the transcript now updates only the messages that changed instead of redrawing everything, so your text selection, open step lists and scroll position stay put while Claude replies. Very long chats show the newest 200 items, with a “Show earlier” button that keeps your place.
- Claude’s replies now show as Markdown: headings, lists, quotes, bold and italic, links (http, https and mailto only), and code blocks with the language shown and a Copy button. Everything else, including any HTML in a reply, is shown as plain text. Your own messages stay plain.
- Message history in the message box: press Up on its first line to recall your earlier messages in this chat, and Down to move forward again; moving past the newest brings back what you were typing. The command palette also has “Resend last message”. History is read from the chat itself, so nothing new is stored.
- Programs the server starts (Claude Code, a chat’s shell and terminal, git and gh) no longer inherit the IDE’s own secrets, such as `IDE_PASSWORD`. Tool credentials like `GH_TOKEN`, your SSH agent, `HOME` and `PATH` still pass through.
- Playbooks can now live in a repository: put JSON files in `.ai-ide/playbooks/` and they appear beside your own in every playbook picker. They are checked on load (size, step count and shape), never run by themselves, and can be started from a schedule, a batch or issue chats as well as from a single chat.
- Review can now mark files as viewed. Each chat remembers its marks in this browser, tied to that file’s diff, so a mark clears itself when the file changes. The header shows how many files you have viewed, and “Next unviewed” (or the `N` key, with `V` to mark the open file) jumps to the next file you haven’t looked at. Marks never change the diff or what Revert does.
- Search all chat history: from the command palette (“Search all chat history…”), find what you or Claude said, tool output and notes across every chat, archived ones too. Results show a snippet with the match marked, ranked best first, and picking one opens the chat and scrolls to that message. Credentials in a snippet are redacted.
- A chat’s pull request can now fix itself: with “Fix failing pull request checks and review comments” on (in Settings, or per chat; off by default), a failing GitHub check or a new review comment is sent back to Claude automatically, at most three times per pull request by default, and never the same run or comment twice. The spend limits, the watchdog and Stop everything still apply.
- Spend is now broken down by model and effort, with input, output and cache tokens and the cache hit rate, in Settings → Account & usage. It also shows today’s pace, the end-of-day forecast and when the daily budget would run out, and sends one early alert a day when the pace points past the budget. Pull request text is now counted as its own kind of spend.
- After each turn, any change to a protected path is flagged in the chat, however it was made (a shell command, a script, any tool), with a button to restore just those files from before the turn. A fresh snapshot is taken first so the restore can be undone, and nothing else is touched. Scheduled and other unattended turns also raise an alert.
- Unattended turns are now blocked, with an alert and a clear warning in the chat, when no snapshot could be taken, so they can never run where they can’t be rewound. Turn on “Unattended turns without a snapshot” in Settings → Safety & watchdog to allow them. Chats you type into are not affected.
- Only unattended turns (scheduled runs, pull request auto-fix, and chats or batches marked unattended) need a snapshot now; turns you queued yourself run as before.
- Keyboard triage: `]` and `[` move to the next and previous chat, `W` jumps to the next chat waiting on you, and `?` opens a cheat sheet listing every shortcut. These keys do nothing while you are typing in a box or the terminal.
- Each chat now keeps its own half-written message. Switching chats or reloading the page no longer loses it or sends it to the wrong chat, and it is cleared when you send or delete the chat. Drafts are kept only in this browser.
- The chat list (`state.json`) now has rolling backups in the data folder. If the file cannot be read, it is kept aside untouched, your chats are recovered from the newest good backup and a notice tells you. Settings, Server lists the backups and restores one, backing up the current list first.

### Fixed
- Later steps of a scheduled playbook, and pull request auto-fix turns, now run with the unattended safety rules (deny list, protected paths, approval timeout), and auto-fix marks review comments and CI logs as untrusted text with secrets redacted.
- A turn refused for lack of a snapshot now counts as stopped: queued steps pause, checks and the next chat do not start, and a batch chat is marked failed. Work held for a worktree setup keeps its batch tag.
- Schedules and batches that use a repository playbook now keep the steps as they were when you saved them, so a later edit to the file cannot change an unattended run.
- Each chat’s pull request now has an Automatic fixes choice and a Resume button, so fixes paused by Stop everything can be turned back on.
- A message that fails to send goes back to the chat it was written in, not whichever chat you moved to; the chat list backup restore refuses while a chat is still working; and an unreadable `state.json` that cannot be moved aside is copied, or left untouched, rather than overwritten.
- Undo merge now works after Remove worktree, and its confirmation says the merged commits are kept under `refs/ide/undone/`.
- Claude’s MCP allow-list no longer starts a repository’s `.mcp.json` servers that Claude Code has not approved: they are left out and shown as needing approval in Claude first. Local servers are also found on Windows, whichever slashes or letter case the folder path uses.
- Up and Down no longer take over the slash-command menu, and Resend last message no longer overwrites a draft you switched chats or kept typing in.
- Find in this chat now searches the whole chat, not only the newest 200 items.
- Continue with a summary now shows your own message in the chat (and in Up-arrow history) instead of the whole briefing, and keeps the failed message’s unattended setting.
- Failed logins are logged at most once a minute per address, with a count, so they cannot push real history out of the audit log.
- Settings opens faster: leftover worktrees are scanned only when Server is shown, and the scan no longer holds up the server.
- The setup check now shows leftover worktrees and missing Claude session files as warnings, not green ticks.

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

[Unreleased]: https://github.com/NexxusDrakoMultimedia/AI-IDE/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/NexxusDrakoMultimedia/AI-IDE/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/NexxusDrakoMultimedia/AI-IDE/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/NexxusDrakoMultimedia/AI-IDE/releases/tag/v0.1.0
