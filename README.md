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
- `lib/insights.js` is the **Prompt Miner**. After each turn it asks Claude (one `claude -p --json-schema` call, no tools) to read the transcript and write six cards: the one thing to learn, the one thing to do, what your message meant, why you had to say it, what should change, and whether CLAUDE.md should change. Cards marked DONE are ones the transcript shows were finished. ↻ rewrites them on demand.
- `lib/suggest.js` adds **suggestion cards** inline in the chat:
  - 🔀 **New topic**: checked as you send. If the message doesn't belong in this chat, *Open it in a new chat* stops the turn and starts a new chat with a handoff brief (what just happened, what to carry over, repo state, what was left behind). *Keep it here* dismisses it.
  - 📝 **Save to CLAUDE.md**: a preference you stated or repeated. *Add it* asks Claude to edit CLAUDE.md.
  - 🧵 **Loose end**: side work that deserves its own chat. *Start it in a new chat*.
  - ➡️ **Next step**: the obvious next message. *Send it*, or *Edit first* to put it in the message box.
  - 🗜 **Context**: shown when context passes 50%. *Compact now*.

  Each card shows exactly what will be sent before you accept it, and a dismissed card is not offered again.
- `lib/store.js` keeps everything in `data/state.json`.
- The **Shipped** rail reads live `git` state (last commit, pushed or not, uncommitted files) for every repo a session runs in.

## Billing: subscription or API credits?

The IDE has no credentials of its own. It runs your `claude` CLI, so it uses whatever that CLI is signed in with:

- **Claude Pro or Max** (`/login` with your claude.ai account): chats count against your subscription usage limits.
- **`ANTHROPIC_API_KEY` in the server's environment, or a Console sign-in**: chats bill API credits. An API key in the environment takes precedence over a subscription sign-in, so leave it unset when you start the IDE if you want subscription usage.

Run `/status` in Claude Code to see which account is active. The dollar amounts the IDE shows are Claude Code's estimates ("est."), not charges.

On top of your chat turns, the Prompt Miner makes one call after each turn, and the new-topic check makes one call per message after the first. Turn them off with `INSIGHTS=off` and `SUGGEST_TOPIC=off`, or point them at a cheaper model with `INSIGHTS_MODEL` and `SUGGEST_MODEL`.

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
| `INSIGHTS` | on | `off` stops writing Prompt Miner cards after each turn (↻ still works) |
| `INSIGHTS_MODEL` | `claude-opus-5-5` | Model for Prompt Miner cards and the suggestions that come with them |
| `SUGGEST_TOPIC` | on | `off` stops the new-topic check on each message |
| `SUGGEST_MODEL` | `INSIGHTS_MODEL` | Model for the new-topic check |
| `SUGGEST_COMPACT_AT` | `0.5` | Context share at which the Compact card appears |

The server listens on localhost only by default. It runs Claude Code with file-edit permissions in the folders you give it, so do not expose it on a network without adding authentication.

## Tests

```bash
npm test
```
