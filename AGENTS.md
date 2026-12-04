# Agent guide

Instructions for AI coding agents (and a fast orientation for humans) working in this repository. `CLAUDE.md` points here.

## What this is

Claude Code IDE is a browser workspace for running many Claude Code chats at once and keeping them safe while they run. A Node.js server (`server.js`, `lib/`) runs each message as a `claude -p` turn and serves a plain-JavaScript page (`public/`). It has no npm dependencies, and it is also built as a single executable for Linux (x64) and Windows (x64). It is made by Nexxus Drako Multimedia.

## Commands

```sh
npm start              # serve on http://127.0.0.1:4317
npm run demo           # start with demo chats, for looking around
npm test               # every test file in test/ (node --test)
npm run bundle         # pack cli.js, server.js and lib/ into dist/bundle.js
npm run build:exe      # build the single executable for this OS into dist/
```

Run `npm test` before you finish any change. CI (`.github/workflows/ci.yml`) also runs `node --check` on every source file, runs the tests on Linux (Node 20 and 22) and Windows (Node 22), then builds both executables and runs `test/package.test.js` against each.

## Layout

- `cli.js`: command-line options (`--port`, `--host`, `--data-dir`, `--demo`, ...), then starts `server.js`.
- `server.js`: the HTTP server, the API routes and static files from `public/`.
- `lib/runner.js`, `parse.js`: one Claude Code turn per message in stream-json mode, and the events turned into transcript items.
- `lib/snapshot.js`, `worktree.js`, `git.js`, `split.js`, `pr.js`: git snapshots before each turn, a worktree per chat, splitting a branch and shipping a PR.
- `lib/watchdog.js`, `secrets.js`, `protect.js`, `verify.js`, `rules.js`: the safety features: runaway turns, secret scanning, protected paths, the claim checker and rules from corrections.
- `lib/auth.js`, `actions.js`, `share.js`, `webpush.js`, `alerts.js`: the password login, one-time approval links, read-only share links, Web Push and alerts.
- `lib/config.js`, `store.js`, `platform.js`: every setting, JSON persistence in the data folder, and what differs between running from source and as an executable.
- `public/`: the page. `app.js` is the core; `features*.js` and `settings.js` add to it. No build step.
- `scripts/`: the bundler, the executable build, release notes from `CHANGELOG.md`, and the test runner.
- `test/`: tests. `test/fixtures/fake-claude.js` stands in for the CLI, so the tests need `git` but not Claude Code or an account.

## Rules for changes

1. **The server can run commands.** It answers only this machine unless a password is set, checks the Host header against DNS rebinding, and accepts writes only as JSON from its own origin. Don't weaken any of these, and don't add a route that skips the login check (`OPEN_PATHS` in `server.js` lists the only exceptions).
2. **Untrusted input.** Chat text, file names, git output, Claude's replies and anything from the data folder are untrusted. Escape everything put into HTML, and never assign it to `innerHTML` raw. Pass command arguments as arrays, never through a shell string.
3. **Secrets.** Never log or store a token, password or link token in plain text: only hashes are stored. Exports and share links go through the secret scanner's redaction.
4. **Never lose work.** Merge, Remove, Split, Rewind and Sync must never drop commits or uncommitted changes. Take a snapshot first and keep Undo working.
5. **No dependencies.** The project uses Node's standard library only, which keeps the single executable possible. Ask before adding a package.
6. **Both platforms.** Everything must work on Windows and Linux: paths, `.cmd` shims, Git Bash for the terminal, process-tree stops and line endings.
7. **Tests.** Add tests with the change. Tests must not touch the real network or need a real Claude account.
8. **Versions.** Releases follow Semantic Versioning (see `RELEASING.md`). Add a line under `## [Unreleased]` in `CHANGELOG.md` for any change a user would notice. Don't bump the version yourself.
9. **Licences.** Code is GPL-3.0-or-later. New source files start with this header:

   ```js
   // SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
   // SPDX-License-Identifier: GPL-3.0-or-later
   ```

## Brand and design system

User-facing copy and styling follow the Nexxus Drako Multimedia design system at <https://github.com/NexxusDrakoMultimedia/design-system>. Read its README and `values.md` before changing the look or the wording.

- Voice: warm and direct, Australian English (colour, organise, licence as a noun), sentence-case running text, no emoji as decoration.
- Colour: maroon and gold only, plus black, white and neutral greys. Dark is the primary theme. Never gold text on white. Status colours are colour-blind safe (`success` is blue, not green) and always carry an icon or a word as well as the colour. The colour variables at the top of `public/styles.css` map the design system's tokens; use them instead of new hex values.
- Type: Orbitron for display lines and headings, Exo 2 for body text, both self-hosted in `public/fonts/` (SIL OFL, licences included) so the page makes no third-party request. Code and the terminal stay monospace.
- Flat colour: no gradients or drop shadows. Focus is a solid 2px outline in `--focus` with a 2px offset.
- Icons come from the brand icon set, not emoji. Some emoji icons remain in the page; replace them when you touch that code.
- The Acknowledgement of Country and the queer-by-design statement use the exact wording in `values.md`. Do not paraphrase them.

## Working here

- On Windows, Git for Windows sets `core.autocrlf=true` system-wide, which makes tests that compare file contents fail. CI sets it to `false`. Run the tests locally with `GIT_CONFIG_NOSYSTEM=1 npm test` (bash) or `$env:GIT_CONFIG_NOSYSTEM=1; npm test` (PowerShell).
- The tests check behaviour, not appearance. If you change the page, look at it in a browser (`npm run demo`) or say that you didn't.
- Never push, tag, publish a release or change repository settings unless asked. Pushing a `v*` tag publishes a GitHub release.
- Keep changes small and the diff reviewable. Don't reformat files you are not changing.
