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

On top of your chat turns, the Prompt Miner makes one call after each turn, and the new-topic check makes one call per message after the first. Turn them off or point them at a cheaper model in **Settings → Prompt Miner** and **Settings → Suggestion cards**. **Settings → Account & usage** shows which account is in use and what your chats have cost.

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
| Open Settings | ⚙ or ⌘/Ctrl+, |
| Insert a file path | **Files** tab, click a file |

## Settings

Open **Settings** with ⚙ in the top bar or ⌘/Ctrl+, . Changes save as you make them and apply to the next message, with no restart. Each setting shows where its value comes from (Default, an environment variable, or Saved on the page), and Reset returns it to that fallback.

| Section | What you can set |
| --- | --- |
| **Claude Code** | The command to run (with a **Test** button), permission mode, chat model, effort, and a spend cap per turn |
| **Account & usage** | Which account Claude Code is signed in with, whether chats bill API credits or your subscription, and estimated spend in total, by kind and for your costliest chats |
| **Prompt Miner** | Auto-run after each turn, model, time limit, and how much transcript to send |
| **Suggestion cards** | Each card kind on or off, the new-topic model, and the compact threshold |
| **Workspace** | Machine name, default folder for new chats, when chats go stale, how long closed chats stay listed, and demo mode |
| **Server & data** | Port, address and data folder (shown, set at launch), **Export** of every chat and setting, and **Remove demo chats** |

Settings are stored in `data/settings.json`. Choosing *Bypass permissions* asks you to confirm first.

### Environment variables (optional)

Each environment variable is a fallback that a value saved on the Settings page overrides. Three can only be set this way, because they are needed before the page can load:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `4317` / `127.0.0.1` | Where the server listens |
| `IDE_DATA_DIR` | `./data` | Where chats and settings are stored |
| `NO_SEED` | unset | Start with no demo chats |
| `IDE_ALLOWED_HOSTS` | unset | Extra host names the server answers to, comma-separated (for example a name in `/etc/hosts` that points at this machine) |

The others match settings on the page: `CLAUDE_BIN`, `CLAUDE_PERMISSION_MODE`, `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `CLAUDE_MAX_BUDGET_USD`, `MACHINE_NAME`, `IDE_DEFAULT_CWD`, `DEMO`, `INSIGHTS` (`off`), `INSIGHTS_MODEL`, `INSIGHTS_TIMEOUT_MS`, `INSIGHTS_MAX_CHARS`, `SUGGEST_TOPIC` (`off`), `SUGGEST_MODEL` and `SUGGEST_COMPACT_AT` (0 to 1).

### Security

The server can run commands, so it answers only this machine. It listens on 127.0.0.1 and refuses requests whose Host header isn't local, which blocks DNS rebinding. If you set `HOST` to a specific address, that address is also allowed; to reach it by another name, list the name in `IDE_ALLOWED_HOSTS`. It also refuses any request that changes something unless it is JSON from the IDE's own page, so another website open in your browser can't start chats or change settings. Don't expose it on a network without adding authentication.

## Tests

```bash
npm test
```
