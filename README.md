# AI IDE

![AI IDE](docs/screenshot.png)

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

## Download

Every CI run builds single-file executables for **Linux (x64)** and **Windows (x64)**: open the run under *Actions*, then *Artifacts*. Releases are on the repository's *Releases* page; what changed in each is in [CHANGELOG.md](CHANGELOG.md). Each one has Node and the whole IDE inside it, so the machine needs no Node, only the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in (and `git` for the git features).

- **Linux:** unpack, then run `./ai-ide`.
- **Windows:** unzip, then double-click `ai-ide.exe`. Windows SmartScreen may warn because the file isn't code-signed: choose *More info* → *Run anyway*. Install [Git for Windows](https://git-scm.com/download/win) for the terminal (it runs commands with Git Bash, as Claude Code does) and the git features. A `claude` installed with npm (`claude.cmd`) or the native installer (`claude.exe`) both work.

It opens in your browser and keeps running in its window or terminal; close that, or press Ctrl+C, to stop it. Running it again while it is running just opens the browser. Chats and settings are kept in `%LOCALAPPDATA%\AI-IDE` on Windows and `~/.local/share/ai-ide` on Linux (`$XDG_DATA_HOME` if set), not next to the executable. If you used it when it was called Claude Code IDE, its old folder (`ClaudeCodeIDE` or `claude-code-ide`) keeps being used until a folder under the new name exists.

```
ai-ide [--port 4317] [--host 127.0.0.1] [--data-dir <dir>] [--claude <path>] [--demo] [--no-open] [--version] [--help]
```

`--demo` and `--claude` win over what Settings has saved, for that run (Settings shows *From the command line*). A relative `--claude` path is taken from the folder you ran the command in. If the executable was double-clicked on Windows and cannot start (say the port is taken by something else), its window waits for Enter so you can read why.

To build one yourself, for the OS you're on (Node 20.12+, 22 recommended):

```bash
npm install
```

```bash
npm run build:exe
```

This bundles the server into one file (`scripts/bundle.js`), embeds `public/` as assets, and injects both into a copy of the running Node with [postject](https://github.com/nodejs/postject), giving `dist/ai-ide` or `dist/ai-ide.exe`. postject is the only package, and only for building; the IDE itself still uses none.

## Run it

Needs Node 18+ and, for real chats, the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in. No npm packages. It runs on Linux, macOS and Windows.

```bash
npm start
```

Open http://127.0.0.1:4317. To try the UI without calling Claude:

```bash
npm run demo
```

A fresh install starts empty. Demo mode is only on when you choose it: `--demo` (or `npm run demo`), `DEMO=1`, or the switch in **Settings → Workspace**. Starting demo mode with no chats fills the list with sample chats and sample repositories, which answer with scripted turns and never call Claude. Turning demo mode off removes the sample chats, their tabs and the sample repositories under *Shipped*, and leaves the chats you made alone. `NO_SEED=1` keeps even demo mode empty.

## How it works

- `server.js` serves the UI, a JSON API and a server-sent event stream (`/api/events`) that pushes every session change to the browser.
- `lib/runner.js` runs each message as one `claude -p --input-format stream-json --output-format stream-json` turn in the session's folder, resuming the same Claude session with `--resume` so the conversation continues. Tool calls become collapsible step groups, edits become diffs, usage becomes the context bar.
- **Approvals.** Turns run with `--permission-prompt-tool stdio`, so when Claude needs permission the CLI asks the IDE instead of refusing. The request shows up in the chat as a card with the command, diff or plan, and **Allow**, **Allow and remember** (applies the CLI's own suggestion, such as accepting edits for the rest of the run or allowing `npm test` in this project), **Deny**, or **Deny and say why**. The chat moves to *Waiting on you* until you answer. Which calls ask depends on the permission mode in Settings: *Ask every time* asks before every edit and command; *Accept edits* asks only before commands and other risky tools.
- **Live replies.** Claude's reply streams into the chat as it is written (with `--include-partial-messages`), with a cursor at the end until the turn finishes.
- **Steer mid-turn.** Type while Claude works and press Return: the message goes straight into the running turn (stream-json input with `--replay-user-messages`), and Claude reads it at its next step instead of waiting for the turn to end. It shows with a dashed border, marked *sent mid-turn* and then *read mid-turn*. If the turn is already wrapping up, it is queued and sent as the next turn instead.
- **Fork.** Right-click a chat or use ⌘K → *Fork this chat* to start a new chat from the same conversation, branching at the point you forked even if the original moves on (`--resume <id> --resume-session-at <message> --fork-session`). Both chats can then go different ways; the original is not changed. A fork shares the original's folder and worktree: either chat can merge it, merging or removing waits while either is working, and removing it closes both.
- **Usage meter.** On a Pro or Max subscription, the top bar shows how much of your 5-hour and 7-day limits are used, from the rate-limit events Claude Code reports during each turn, with reset times on hover. It is hidden on API billing.
- **Capabilities.** 🧰 in the chat header lists what that chat can use, as Claude Code reported when the turn started: tools, MCP servers and whether they connected, slash commands, skills, agents and plugins.
- **File viewer.** Click a file in a diff (*Changed …*) or in the **Files** tab to read it with syntax highlighting, the lines changed since the last commit marked in green, and **Next change**. **Mention in message** puts `@path` in the message box. Only files inside the chat's folder or repository open.
- **Saved prompts.** Save text you send often (⌘K → *Save the message box as a prompt…*), then type `/` in the message box to pick a saved prompt or one of the chat's slash commands, or find it in ⌘K. Manage them from ⌘K or **Settings → Workspace**.
- **Export.** Right-click a chat or ⌘K → *Export this chat as Markdown* downloads the conversation, with tool steps in collapsible `<details>` blocks and diffs as `diff` code blocks.
- **Terminal.** ❯_ *Terminal* (or Ctrl+`) opens a terminal under the chat. Commands run one at a time with `bash -lc` in the chat's folder, and `cd` carries over to the next command. Output streams in; Ctrl+C stops the running command (and anything it started), Ctrl+L clears, ↑/↓ recall history. There is no TTY, so editors, prompts and REPLs don't work; use it for `git`, test runs, builds and the like. Turn it off in **Settings → Workspace**.
- **Scheduled chats.** ⏰ in the chat header sends a message to that chat every hour, day, weekday or week at a set time (server time zone). A run is skipped, with a note in the chat, when the chat is busy, waiting on an approval, or schedules are paused in **Settings → Workspace**; a run missed while the server was down is made up if it is less than 6 hours late. The server must be running for schedules to fire.
- **Rewind.** Before each turn the IDE snapshots the chat's repository: a commit object built from a temporary index, kept under `refs/ide/snapshots/`, so your branch, index and stash are not touched. Hover a message you sent and click **↶ Rewind** to go back to before it: the chat and the files, the chat only, or the files only. Rewinding the chat drops that message and everything after it, puts your message back in the box to edit, and the next turn continues Claude's conversation from just before it (`--resume-session-at` with `--fork-session`). Rewinding files removes files added since, puts changed and deleted ones back, and moves the branch back over commits made since, unless they were pushed. Snapshots are skipped outside git repositories and in folders with more than 5,000 untracked files; turn them off in **Settings → Claude Code**.
- **Review changes.** **± Review** in the chat header shows every change since the chat started, or since before any of your messages: files with added and removed line counts, each hunk with **Revert this change**, and **Revert file**. It compares the snapshot with the folder as it is now, so it includes your own edits too.
- **Mode, model and effort per chat.** The bar above the message box sets the permission mode (*Ask every time*, *Accept edits*, *Plan first*, *Don't ask*), the model and the effort for this chat; empty means the Settings default. In *Plan first* Claude proposes a plan and waits: the card offers **Approve plan** (then asks before each edit), **Approve and accept edits**, **Keep planning**, or **Keep planning, with feedback**.
- **To-do list.** When Claude keeps a task list (TodoWrite, or TaskCreate and TaskUpdate), it is pinned under *You asked* with progress and the step in progress. Click the header to fold it.
- **Subagents.** Each subagent Claude starts (the Agent or Task tool) is its own card with its type, the task it was given, its tool calls, tokens, time and result, instead of being mixed into the main chat's steps.
- **Compare models.** ⌘K → *Compare models…* sends one message to 2–4 new chats, each with a different model and its own worktree. The comparison shows each one's status, time, estimated cost and changed files, with **Open**, **Review** and **Keep this one**, which merges that chat's commits and removes the other worktrees.
- **Preview.** When a reply or the terminal mentions a dev server (`http://localhost:5173` and the like), **▶ :5173** appears in the chat header. It opens the app in a pane under the chat that reloads after each turn, with **↗** to open it in a tab; ⌘K → *Preview a dev server…* takes any port. On the machine the IDE runs on the pane loads the port directly. From another device, with a password set, it goes through a proxy on the next port up (`IDE_PREVIEW_PORT` to change it) that requires the IDE login and passes WebSockets for hot reload. Behind an HTTPS reverse proxy, forward a second address to that port and set `IDE_PREVIEW_URL` to it, so the pane loads over HTTPS too.
- **Find in a chat.** ⌕ in the chat header or ⌘/Ctrl+Shift+F highlights matches in the transcript, opening collapsed steps; Return and Shift+Return move between them.
- **Tags and archive.** Right-click a chat to give it tags (shown on the row; click a tag above the list to filter, and search matches tags) or to archive it. Archived chats leave the other groups and sit in a folded *Archived* group at the bottom.
- **Images.** Paste, drop or 📎-attach up to 6 PNG, JPEG, GIF or WebP images (5 MB each) to a message. They are saved under `data/uploads` and sent to Claude with the text.
- **Worktrees.** Tick *Work in its own git worktree* when starting a chat (or turn it on for every chat in Settings) and the chat gets its own branch, `ide/<number>-<title>`, checked out under `data/worktrees`. Parallel chats in one repo then never edit the same files. The chat header shows how many commits are ready; **Merge into main** merges them back with `--no-ff` (refusing when there is uncommitted work, and aborting cleanly on a conflict), and **Remove worktree** deletes the folder, keeping the branch unless it is fully merged.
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
- The **Shipped** rail reads live `git` state (branch, last commit, pushed or not, uncommitted files) for every repo a session runs in, worktrees included. Each card has **Diff** (every uncommitted change), **Commit…** (stages everything; *Write it for me* asks Claude for a message from the diff), **Push**, and **Open PR**, which opens GitHub's or GitLab's new pull request page for the branch, pushing first if needed.
- **Import** (⤓ above the session list) lists the chats in your Claude Code history (`~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects`). An imported chat shows the old messages and resumes the same conversation.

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
| Pin, rename, tag, archive, close, delete | Right-click a session |
| Rewind to before a message | Hover it, **↶ Rewind** |
| Review or revert changes | **± Review** in the chat header |
| Find in this chat | ⌘/Ctrl+Shift+F or ⌕ |
| Plan first, or change model or effort | The bar above the message box |
| Compare models | ⌘/Ctrl+K → *Compare models…* |
| Preview a dev server | **▶ :port** in the chat header |
| Switch tabs | Click, or ⌘/Ctrl+1…9; ⌘/Ctrl+W closes |
| Stop a running turn | Esc or **Stop** |
| Message while Claude works | Type and press Return; Claude reads it at its next step |
| Fork or export a chat | Right-click it, or ⌘/Ctrl+K |
| Read a changed file | Click its name in a diff, or click it in **Files** |
| Insert a saved prompt or slash command | Type `/` in the message box |
| Terminal | Ctrl+\` or ❯_ *Terminal* |
| Run a chat on a schedule | ⏰ in the chat header |
| Compact context | **Compact** (sends `/compact`) |
| Open Settings | ⚙ or ⌘/Ctrl+, |
| Insert a file path | **Files** tab, click a file, **Mention in message** |
| Run any command or jump to a chat | ⌘/Ctrl+K |
| Attach images | Paste, drop, or 📎 |
| Answer an approval | The buttons on the card in the chat |
| Import Claude Code chats | ⤓ above the session list |
| Everything waiting on you, by keyboard | ⌘/Ctrl+J, the triage inbox (A allow, D deny, R reply, V review, M merge, S snooze 30 min, ⏎ open) |
| Start several chats at once | ⌘/Ctrl+K → *Start several chats…*: one task per line, a few working at a time |
| Stop every turn, setup and check | **■ Stop everything** in the top bar |
| Sync a worktree chat with its base branch | **Sync with main** in the worktree bar; on a conflict, **Ask Claude to resolve** or **Abort sync** |
| Run the repository's tests or lint | **✓ Checks** in the chat header |
| Open a pull request from the chat | **⇪ Ship** in the chat header (needs the GitHub CLI, `gh`) |
| Check the setup | ⌘/Ctrl+K → *Setup check*: Claude Code and its version, sign-in, git, Git Bash on Windows, the data folder and the port, each with how to fix it. It opens by itself the first time, and from a “not found” error |
| Pick a folder | In *New session*, the Folder field lists recent folders with their branch and changed files; **Browse…** walks folders (names only, inside your home folder unless *Browse outside home* is on) |
| Line up messages for later | Type, then **⏱ Later** or Alt+Return: sent after this turn ends well. Shift-click or Alt+Shift+Return: after the checks pass. The queue sits above the message box and is kept on the server |
| See what happened while you were away | Coming back after 20 minutes shows *Since you left*: what each chat did, what is waiting, problems and cost. Also ⌘/Ctrl+K → *Since you left…*. Chats that finished since you last looked have a blue dot |
| A second opinion before merging | **🔍 Second look** in the chat header: another model reads the changes against what you asked and pins notes to files and lines; **Send checked notes to Claude** |
| Start chats from GitHub issues | *New session* → **From GitHub issues…**, or ⌘/Ctrl+K. Each picked issue becomes a chat (in its own worktree by default) and its pull request gets “Closes #N” |
| Instructions or subagents for one chat | **✎ Instructions** in the bar above the message box: text added to the system prompt, an output style, and subagents only this chat has |
| Open in your editor | Pick an editor in Settings → Workspace; then **↗** next to changed files, in the file viewer, in review notes and on `file:line` in check logs, and **↗ Editor** in the chat header |
| Send something to another chat | **↪** on a reply, change or subagent result (select text first to send only that), or *Send to another chat…* in the checks and review dialogs |
| Comment on the diff | In **Review all changes**, click a line and write what should change. Every comment goes to Claude as one message (**Send to Claude**), or waits for the end of the turn while Claude works |
| Show Claude the page | 📷 in the preview's header: the IDE opens the page in a headless Chrome, Chromium or Edge already on the server (Settings → Workspace → *Screenshot browser* to choose one) and sends the picture. Optionally after every turn that changes front-end files |
| Dictate | 🎤 next to the send button, in browsers with speech recognition (Chrome, Edge, Safari) |
| Playbooks | ⌘/Ctrl+K → *Playbooks…*: a saved series of steps for a task, such as the built-in *Plan, build, check, review, ship*. Each step is a message to Claude, a second look or a draft pull request, and waits for its gate: the turn before it, passing checks, or you pressing **Resume**. Run one in the open chat, a new chat, or from *New session* |
| Start a chat after another | *New session* → *Start after chat …* when it merges or finishes its turn. The chat keeps its message and makes its worktree only when it starts, so it has the other chat's change; **Start now** and **Cancel** are in its banner |
| Best of N | *Compare models* with several *Tries per model*, then **⚖ Judge the attempts**: a judge model reads each attempt's changes (shown as A, B, C, D, not by model), scores them and picks a winner; **🏆 Merge the winner** keeps it and removes the others |
| Split a branch | ⌘/Ctrl+K → *Split this branch…*: Claude rewrites a worktree's branch as topic commits, or a stack of draft pull requests. The IDE saves the branch and every file first, checks afterwards that the files are exactly as before, and **Undo the split** puts it all back |
| See what the chats came to | ⌘/Ctrl+K → *Results report…*: per repository over 7, 30 or 90 days, chats merged, open and dropped, cost and cost per merged change, average turn, how often “the tests pass” held up, review and check outcomes, commands you denied most, and why the watchdog stopped turns |
| Rules from corrections | ⌘/Ctrl+K → *Rules from corrections…*: a command you denied twice becomes a suggested deny rule, one you allowed three times an allow rule (never for `rm`, `sudo`, force pushes and the like), and messages that correct Claude (“don't…”, “always…”, “use X instead”) CLAUDE.md lines. Edit, choose where it goes, Save |
| Share one chat | **🔗 Share** in the chat header: a read-only link (1 hour, 24 hours or 7 days, optionally with the diff) for someone without a login. Secrets are masked, only a hash of the link is stored, and **Revoke** ends it at once |
| End the day | ⌘/Ctrl+K → *Wrap up the day…*: every worktree with what is left in it (uncommitted, not merged, merged, not pushed, size, checks, PR), and bulk **Merge**, **Push**, **Remove worktrees** (only those with nothing to lose) and **Archive** |

**Per repository.** ⌘/Ctrl+K → *Repository settings* holds what belongs to one repository, shared by all its worktrees:
- *Worktree setup*: files git does not carry (such as `.env`) to copy into a new worktree, and a command to run there (such as `npm ci`). The chat's first message waits until setup finishes; if it fails, **Retry** or **Skip**.
- *Checks*: a test or lint command (the IDE suggests one from `package.json`, `Cargo.toml`, `go.mod`, pytest or a Makefile). It runs after each turn that changed files, and the chat shows pass, failed or stale (the files changed since). **Send failure to Claude** passes the end of the log on, or Claude can get it automatically up to a set number of times. **Merge** warns when the checks failed or did not run on the current files.

**Safety nets.**
- *Claim check*: when Claude ends a turn saying the tests, build, lint or type check pass, the reply gets a receipt: ✓ the matching command ran after the last edit and passed, ◌ files changed after it ran, ✗ the last run failed, or ? nothing like it ran. It reads the turn's own commands; it runs nothing.
- *Protected paths* (Settings → Safety & watchdog, plus *Repository settings*): CI workflows, `.claude/`, `CLAUDE.md` and migrations by default. Claude must ask before editing them (unattended chats may not edit them at all), and Merge asks first when the branch changes or moves them. Patterns are gitignore-style: a plain name, or `name/**`, matches at any depth; a leading `/` or a slash in the middle anchors it to the repository's top.
- *Second look before merge*: with *Review before merge* on, Merge asks for a second review that read the files as they are now; a review that found blocking problems always asks.
- *Overlaps*: when two open chats in the same repository edited the same file (worktrees included), both show **⇄** with the other chat and the files, and Merge warns.
- *Secret scanner*: files Claude writes are scanned for keys and tokens (AWS, GitHub, Anthropic, OpenAI, Slack, Stripe, Google, private keys, JWTs, passwords in URLs, and random-looking values assigned to names like `api_key`). Commit, push and merge stop when they would include one, offering *Remove from the commit*, *Add to .gitignore*, *Not secrets* (remembered for that repository) or *anyway*. Exports replace secrets with `[redacted]`.
- *Watchdog* (Settings → Safety & watchdog): stops a turn that runs too long (time waiting for your approval does not count), makes too many tool calls, repeats the same call, or passes the chat's spend limit. The chat then shows why, with **Continue**, **Continue with a hint** and **Rewind files**.
- *Unattended*: scheduled runs and chats marked unattended use a fixed permission mode (default *Accept edits*), ignore “Allow and remember” choices, may never use the rules in *Never allowed when unattended*, and get half the watchdog's limits. Optionally a scheduled run is skipped unless its chat has its own worktree.

**Alerts away from the computer.** Settings → Alerts sends a message to an ntfy topic, a Slack or Discord webhook, or any URL that takes JSON when a chat finishes, waits on you, needs an approval for a few minutes, is stopped by the watchdog, fails, or gets pull request comments. By default only while no IDE tab is open and visible (unattended chats always), with optional quiet hours. Each alert links back to the chat (set *Public address* when you reach the IDE by another name). In unattended turns, an approval nobody answers is denied after 15 minutes with a reason Claude can read, so the turn goes on without it.

**Approve from your phone.** Turn on *Allow or deny from the alert* (Settings → Alerts) and an approval alert carries **Allow** and **Deny**: ntfy shows them as buttons, Slack and Discord as links to a confirm page, and push notifications as actions. Each link works once, for six hours, and using one spends the other; a command that looks destructive (`rm -rf`, force push, `sudo`, `curl | sh`…) only gets Deny. Anyone who can read your alerts can use the links, so keep the topic private.

**Install it on a phone.** Over HTTPS (or on localhost), the IDE is an installable app: on iPhone, Share → *Add to Home Screen*; on Android or desktop Chrome, *Install*. Settings → Alerts → **Turn on for this device** then sends alerts as push notifications (Web Push, encrypted end to end, no third-party service account) even with the page closed.

**Pull request comments.** While a chat has an open pull request, its review comments show in the **PR** dialog and the triage inbox; send them to Claude, reply or resolve them from there.

**Notifications.** With *Desktop notifications* on (Settings → Workspace), the IDE tells you when a chat finishes, waits on you or needs an approval while you're looking at another chat, tab or app. The first time, use 🔔 *Turn on notifications* in the top bar so the browser can ask for permission. Clicking a notification opens that chat.

**On a phone.** Narrow screens show one section at a time, with Chats, Chat, Insights and Repos in a bottom bar; the Chats button shows how many chats are waiting on you. See *Remote access* below to reach the IDE from a phone.

## Settings

Open **Settings** with ⚙ in the top bar or ⌘/Ctrl+, . Changes save as you make them and apply to the next message, with no restart. Each setting shows where its value comes from (Default, an environment variable, or Saved on the page), and Reset returns it to that fallback.

| Section | What you can set |
| --- | --- |
| **Claude Code** | The command to run (with a **Test** button), permission mode, chat model, effort, a spend cap per turn, and snapshots for rewind |
| **Claude Code files** | Claude Code's own files, for you everywhere (`~/.claude`) or for a project: CLAUDE.md, permission rules (allow, ask, deny, default mode, extra folders), hooks as JSON, and MCP servers (listed with their health, added or removed with `claude mcp`). The CLI reads the same files. The old version of each file is kept in the IDE's data folder under `backups/`, not in the repository |
| **Alerts** | Where alerts go, when (unattended only, while away, always), which kinds, how long an approval waits before it alerts, quiet hours, the public address for links, Allow/Deny in approval alerts, and push to this device, with **Send a test alert** |
| **Safety & watchdog** | Longest turn, most tool calls per turn, how many identical calls stop a turn, a spend limit per chat, the unattended permission mode, rules never allowed when unattended, whether unattended runs need a worktree, how long an unanswered approval waits before it is denied, protected paths, the second review's model, and whether Merge needs a fresh second review |
| **Account & usage** | Which account Claude Code is signed in with, whether chats bill API credits or your subscription, estimated spend in total, by kind and for your costliest chats, a spend history chart by day (7, 30 or 90 days) with totals by repository and chat, and a daily budget that warns you, or stops new turns, once passed |
| **Prompt Miner** | Auto-run after each turn, model, time limit, and how much transcript to send |
| **Suggestion cards** | Each card kind on or off, the new-topic model, and the compact threshold |
| **Workspace** | Machine name, default folder for new chats, worktrees for new chats, desktop notifications, the terminal, pausing scheduled chats, whether the folder picker may browse outside your home folder, when chats go stale, how long closed chats stay listed, and demo mode. Also lists your scheduled chats and saved prompts |
| **Remote access** | A password for opening the IDE from other devices, with steps for doing so |
| **Server & data** | Port, address and data folder (shown, set at launch), **Export** of every chat and setting, and **Remove demo chats** |

Settings are stored in `data/settings.json`. Choosing *Bypass permissions* asks you to confirm first.

### Environment variables (optional)

Each environment variable is a fallback that a value saved on the Settings page overrides. Three can only be set this way, because they are needed before the page can load:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `4317` / `127.0.0.1` | Where the server listens |
| `IDE_DATA_DIR` | `./data` | Where chats and settings are stored |
| `DEMO` | unset | Start in demo mode (scripted replies, sample chats in an empty list) |
| `NO_SEED` | unset | Don't add sample chats, even in demo mode |
| `IDE_ALLOWED_HOSTS` | unset | Extra host names the server answers to, comma-separated (for example a name in `/etc/hosts` that points at this machine). Not needed once a password is set |
| `IDE_PASSWORD` | unset | A login password, as an alternative to setting one on the Settings page |
| `IDE_ALLOW_NO_PASSWORD` | unset | Let the server listen on a network address without a password, for when something in front of it already handles login |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Import looks for Claude Code's history |

The others match settings on the page: `CLAUDE_BIN`, `CLAUDE_PERMISSION_MODE`, `CLAUDE_MODEL`, `CLAUDE_EFFORT`, `CLAUDE_MAX_BUDGET_USD`, `MACHINE_NAME`, `IDE_DEFAULT_CWD`, `DEMO`, `INSIGHTS` (`off`), `INSIGHTS_MODEL`, `INSIGHTS_TIMEOUT_MS`, `INSIGHTS_MAX_CHARS`, `SUGGEST_TOPIC` (`off`), `SUGGEST_MODEL` and `SUGGEST_COMPACT_AT` (0 to 1).

### Security

The server can run commands (Claude's, and yours in the terminal), so it answers only this machine. It listens on 127.0.0.1 and refuses requests whose Host header isn't local, which blocks DNS rebinding. If you set `HOST` to a specific address, that address is also allowed; to reach it by another name, list the name in `IDE_ALLOWED_HOSTS`. It also refuses any request that changes something unless it is JSON from the IDE's own page, so another website open in your browser can't start chats or change settings.

### Remote access

To use the IDE from a phone or another computer:

1. Set a password in **Settings → Remote access** (or start with `IDE_PASSWORD`). Only a salted scrypt hash is stored.
2. Restart with `HOST=0.0.0.0 npm start`, or your VPN address instead of `0.0.0.0`. The server refuses to listen on a network address without a password.
3. Open `http://<this computer's address>:4317` on the other device and log in. On a phone you can add it to the home screen.

With a password set, every page and API call needs a login cookie (HttpOnly, SameSite=Strict, 30 days), so the server answers any host name. Password checks run one at a time per address, and each wrong guess makes the next answer slower (up to 5 seconds), so guessing is slow but nobody can lock you out. Changing the password logs out every other browser. Traffic is plain HTTP, so use this over a VPN such as Tailscale, an SSH tunnel or an HTTPS proxy, never the open internet.

## Releasing

Versions follow [Semantic Versioning](https://semver.org/) and changes are recorded in [CHANGELOG.md](CHANGELOG.md). Pushing a `v*` tag builds both executables and publishes them as a GitHub release; [RELEASING.md](RELEASING.md) has the steps.

## Tests

```bash
npm test
```

The tests use a stand-in for the CLI (`test/fixtures/fake-claude.js`) and temporary git repositories, so they need `git` but not Claude Code or an account. `test/package.test.js` starts the bundled app as its own process and checks the page, a chat turn, the terminal and the data folder; with `IDE_EXE=dist/ai-ide` it runs the same checks against a built executable.

GitHub Actions (`.github/workflows/ci.yml`) runs the tests on Linux (Node 20 and 22) and Windows (Node 22) for every push and pull request, then builds the Linux and Windows executables, runs `test/package.test.js` against each, and uploads them as artifacts. On a `v*` tag it publishes them as a release.

## Contributing

Bug reports, fixes and ideas are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) first, and report security problems privately as [SECURITY.md](SECURITY.md) explains. [AGENTS.md](AGENTS.md) is the guide for AI coding agents, and a quick orientation for people too. Everyone who has helped is listed in [CONTRIBUTORS.md](CONTRIBUTORS.md).

## Licence

Copyright © 2026 Nexxus Drako Multimedia.

AI IDE is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for details.

Orbitron and Exo 2, the brand fonts, are bundled under the SIL Open Font License 1.1; their licences are in [public/fonts/](public/fonts/). AI IDE is an independent project, not made or endorsed by Anthropic.

---

Made on stolen Jagera and Turrbal land. Sovereignty never ceded. Always was, always will be Aboriginal land.
