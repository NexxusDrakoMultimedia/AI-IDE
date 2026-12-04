# Claude Code IDE

![Claude Code IDE](docs/screenshot.png)

A multi-session workspace for Claude Code, in the browser. Run many Claude Code chats side by side, see at a glance which ones are waiting on you, and keep each chat's original ask in view.

```
┌ Prompt Miner ┬ Sessions ─────────┬ Tabs ─────────────────────────┬ Right rail ─────┐
│ first message│ Pinned            │ 0201: … · repo                 │ Yes / Decline    │
│ as a quote   │ 🔔 Waiting on you │ Context · Cache · Active now   │ In progress      │
│ insight cards│ ⚙️ Active         │ YOU ASKED …                    │ Shipped repos    │
│ DONE badges  │ ⏸ Stale / Chats   │ steps · hooks · diffs · reply  │  build, commit,  │
│              │ ✓ Recently closed │ Context bar · composer         │  uncommitted     │
└──────────────┴───────────────────┴────────────────────────────────┴──────────────────┘
```

## Run it

Needs Node 18+ and, for real chats, the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in. No npm packages.

```bash
npm start
```

Open http://127.0.0.1:4317. To try the UI without calling Claude:

```bash
npm run demo
```

A fresh install is seeded with demo sessions so the layout is populated. Seeded sessions answer with scripted demo turns; sessions you create run the real CLI. Start with `NO_SEED=1` for an empty list, or delete `data/state.json` to reset.

## How it works

- `server.js` serves the UI, a JSON API and a server-sent event stream (`/api/events`) that pushes every session change to the browser.
- `lib/runner.js` runs each message as one `claude -p --output-format stream-json --verbose` turn in the session's folder, resuming the same Claude session with `--resume` so the conversation continues. Tool calls become collapsible step groups, edits become diffs, usage becomes the context bar.
- After a turn, a reply that asks questions puts the session in **Waiting on you** (amber, blinking). A reply that ends in a numbered menu puts a **Yes / Decline** card in the right rail; Yes sends option 1.
- `lib/store.js` keeps everything in `data/state.json`.
- The **Shipped** rail reads live `git` state (last commit, pushed or not, uncommitted files) for every repo a session runs in.

## Using it

| Action | How |
| --- | --- |
| New session | ＋ or ⌘/Ctrl+N; pick a folder, optional first message |
| Search titles and transcripts | ⌘/Ctrl+F |
| Pin, rename, close, delete | Right-click a session |
| Switch tabs | Click, or ⌘/Ctrl+1…9; ⌘/Ctrl+W closes |
| Stop a running turn | Esc or **Stop** |
| Message while Claude works | Type and press Return; it is queued and sent when the turn ends |
| Compact context | **Compact** (sends `/compact`) |
| Insert a file path | **Files** tab, click a file |

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `4317` / `127.0.0.1` | Where the server listens |
| `CLAUDE_BIN` | `claude` | CLI to run |
| `CLAUDE_PERMISSION_MODE` | `acceptEdits` | Passed to `--permission-mode` |
| `CLAUDE_MODEL` | CLI default | Passed to `--model` |
| `MACHINE_NAME` | hostname | Name in the top bar |
| `IDE_DATA_DIR` | `./data` | Where state is stored |
| `DEMO` | unset | Scripted turns instead of the CLI |
| `NO_SEED` | unset | Start with no demo sessions |

The server listens on localhost only by default. It runs Claude Code with file-edit permissions in the folders you give it, so do not expose it on a network without adding authentication.

## Tests

```bash
npm test
```
