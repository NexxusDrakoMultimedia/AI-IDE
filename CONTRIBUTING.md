# Contributing

Thanks for wanting to help with Claude Code IDE. Everyone is welcome here; please read the [Code of Conduct](CODE_OF_CONDUCT.md) first.

## Ways to help

- **Use it and tell me what's off.** Bug reports and "this felt wrong" notes are gold. Say which OS you're on, whether you run it from source or as an executable, and what the Doctor in Settings reports.
- **Fix a bug or improve the page.** Small, focused pull requests are easiest to review.
- **Suggest a feature.** Open an issue and talk it through first, especially anything that touches approvals, git or remote access.
- **Report a security problem privately.** See [SECURITY.md](SECURITY.md).

## Setting up

You need Node.js 20 or later and `git`. Claude Code itself is only needed to run real chats; the tests use a stand-in.

```sh
npm ci
npm run demo         # http://127.0.0.1:4317 with demo chats
npm test
```

On Windows, run the tests with `$env:GIT_CONFIG_NOSYSTEM=1; npm test` in PowerShell. Git for Windows turns on `core.autocrlf` system-wide, which makes some tests fail locally; CI turns it off.

`npm test` must pass before you open a pull request. CI runs it on Linux and Windows.

## Guidelines

- Read [AGENTS.md](AGENTS.md): it explains the layout and the rules that keep the server safe and your work from being lost.
- Add tests with your change. The project has no npm dependencies; please don't add one without asking first.
- Make sure it works on both Windows and Linux.
- User-facing words and styling follow the [design system](https://github.com/NexxusDrakoMultimedia/design-system): Australian English, warm and direct, maroon and gold, no emoji as decoration.
- Add a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for anything a user would notice. Releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html); don't bump the version yourself, see [RELEASING.md](RELEASING.md).
- Using an AI assistant is fine. Check what it wrote, run the tests yourself, and say so in the pull request.

## Licensing of contributions

By contributing you agree that your work is released under the GNU General Public License, version 3 or later ([LICENSE](LICENSE)). New source files start with the SPDX header shown in [AGENTS.md](AGENTS.md).

Add yourself to [CONTRIBUTORS.md](CONTRIBUTORS.md) in your first pull request if you would like to be listed.
