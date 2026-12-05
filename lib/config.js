'use strict';
// Every setting the IDE has, in one place. A value comes from (first match wins):
//   1. the Settings page (saved in data/settings.json)
//   2. the environment variable named in `env`
//   3. the default here
// Modules call config.get(key) when they need a value, so changes apply without a restart,
// except settings marked `launch`, which are read once when the server starts.

const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = require('./platform').dataDir();
const FILE = path.join(DATA_DIR, 'settings.json');

const PERMISSION_MODES = [
  { value: 'acceptEdits', label: 'Accept edits', help: 'Claude edits files without asking and asks in the chat before commands and other risky tools.' },
  { value: 'manual', label: 'Ask every time', help: 'Claude asks in the chat before every edit, command or other tool that needs approval.' },
  { value: 'auto', label: 'Auto', help: 'Claude Code decides per tool call and refuses high-risk calls; it rarely asks.' },
  { value: 'dontAsk', label: 'Don’t ask', help: 'Anything that would need approval is refused instead of asked.' },
  { value: 'plan', label: 'Plan only', help: 'Claude reads and plans but changes nothing. You approve the plan in the chat.' },
  { value: 'bypassPermissions', label: 'Bypass permissions', help: 'Claude runs every tool without checks. Only in a disposable folder or sandbox.', danger: true },
];
const EFFORTS = [
  { value: '', label: 'CLI default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' },
];
const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];

// type: string | number | bool | enum | path. `launch`: read only at startup.
const SETTINGS = [
  // Claude Code
  { key: 'claudeBin', group: 'claude', env: 'CLAUDE_BIN', type: 'string', default: 'claude', label: 'Claude Code command', help: 'The command or full path the IDE runs for every chat. Use Test to check it.' },
  { key: 'permissionMode', group: 'claude', env: 'CLAUDE_PERMISSION_MODE', type: 'enum', default: 'acceptEdits', options: PERMISSION_MODES, label: 'Permission mode', help: 'What Claude may do without asking. Applies to the next message in every chat.' },
  { key: 'chatModel', group: 'claude', env: 'CLAUDE_MODEL', type: 'string', default: '', suggestions: MODELS, label: 'Chat model', help: 'Leave empty for the model your Claude Code is set to.', placeholder: 'CLI default' },
  { key: 'chatEffort', group: 'claude', env: 'CLAUDE_EFFORT', type: 'enum', default: '', options: EFFORTS, label: 'Effort', help: 'How hard Claude thinks per turn. Higher is slower and uses more.' },
  { key: 'snapshots', group: 'claude', type: 'bool', default: true, label: 'Snapshot files before each turn', help: 'Saves a git snapshot of the chat’s folder before every turn (without touching your branch or staging), so you can rewind a turn and review everything a chat changed. Only in git repositories.' },
  { key: 'turnBudgetUsd', group: 'claude', env: 'CLAUDE_MAX_BUDGET_USD', type: 'number', default: 0, min: 0, max: 1000, step: 0.5, unit: 'USD', label: 'Spend cap per turn', help: 'Stop a turn once its estimated cost passes this. 0 means no cap.' },

  // Watchdog and unattended runs
  { key: 'watchdogMinutes', group: 'safety', type: 'number', default: 90, min: 0, max: 1440, step: 5, unit: 'minutes', label: 'Longest turn', help: 'Stop a turn that runs longer than this. Time spent waiting for your approval does not count. 0 means no limit. Unattended turns get half.' },
  { key: 'watchdogToolCalls', group: 'safety', type: 'number', default: 400, min: 0, max: 10000, step: 10, unit: 'calls', label: 'Most tool calls per turn', help: 'Stop a turn after this many tool calls, its subagents’ included. 0 means no limit. Unattended turns get half.' },
  { key: 'watchdogRepeats', group: 'safety', type: 'number', default: 6, min: 0, max: 100, step: 1, unit: 'times', label: 'Same call repeated', help: 'Stop a turn that makes exactly the same tool call this many times, such as rerunning a test that keeps failing the same way. 0 turns this off. Unattended turns stop at 4.' },
  { key: 'chatBudgetUsd', group: 'safety', type: 'number', default: 0, min: 0, max: 10000, step: 1, unit: 'USD', label: 'Spend limit per chat', help: 'Stop a chat once its estimated spend passes this, until you choose to continue. 0 means no limit.' },
  { key: 'unattendedMode', group: 'safety', type: 'enum', default: 'acceptEdits', options: PERMISSION_MODES.filter((m) => m.value !== 'bypassPermissions'), label: 'Unattended permission mode', help: 'Used by scheduled runs and chats marked unattended, instead of the chat’s own mode. “Allow and remember” choices are not applied to them.' },
  { key: 'unattendedDeny', group: 'safety', type: 'string', default: 'Bash(git push:*), Bash(rm -rf:*), Bash(sudo:*)', label: 'Never allowed when unattended', help: 'Comma-separated Claude Code permission rules that unattended turns may never use.' },
  { key: 'unattendedMcp', group: 'safety', type: 'string', default: '', label: 'MCP servers for unattended runs', help: 'Which configured MCP servers scheduled runs and chats marked unattended may use, as a comma-separated list of names. Empty means all of them (unchanged). A single - means none. Only the listed servers are loaded, and a chat’s own choice narrows this further.' },
  { key: 'unattendedRequireWorktree', group: 'safety', type: 'bool', default: false, label: 'Unattended runs need a worktree', help: 'Skip a scheduled run, with a note, when its chat works in the main checkout instead of its own worktree.' },
  { key: 'unattendedNoSnapshot', group: 'safety', type: 'enum', default: 'refuse', options: [{ value: 'refuse', label: 'Refuse the turn (safest)' }, { value: 'allow', label: 'Run it without a snapshot' }], label: 'Unattended turns without a snapshot', help: 'Unattended turns (scheduled runs, pull request auto-fix, and chats or batches marked unattended) can’t be rewound without a snapshot. By default they are blocked, with an alert, when none was taken (not a git repository, snapshots off, or the snapshot failed). Chats you type into are not affected.' },
  { key: 'approvalTimeoutMin', group: 'safety', type: 'number', default: 15, min: 0, max: 1440, step: 1, unit: 'minutes', label: 'Unanswered approvals', help: 'In an unattended turn, deny an approval nobody answers within this long, with a reason Claude can read, so the turn goes on without it instead of waiting until the watchdog stops it. 0 means wait.' },
  { key: 'approvalTimeoutAll', group: 'safety', type: 'bool', default: false, label: 'Time out approvals in every chat', help: 'Also deny unanswered approvals in chats you are running yourself, after the same time.' },
  { key: 'protectPaths', group: 'safety', type: 'string', default: '.github/workflows/**, .claude/**, CLAUDE.md, **/migrations/**', label: 'Protected paths', help: 'Comma-separated paths (gitignore-style, from the repository’s top; a leading / or a slash in the middle anchors a path to the top, otherwise it matches at any depth) that Claude must ask before editing, in every repository. Unattended turns may not edit them at all. Merge warns when a chat changed them. Add more per repository in its settings.' },
  { key: 'reviewModel', group: 'safety', type: 'string', default: '', suggestions: MODELS, label: 'Second review model', help: 'The model that reads a chat’s changes before you merge. Empty uses the Prompt Miner model.', placeholder: 'Same as Prompt Miner' },
  { key: 'mergePreflight', group: 'safety', type: 'bool', default: false, label: 'Run the checks on the merged result before merging', help: 'Merge tries the merge in a temporary copy, runs the repository’s checks command there, and warns if it fails. Nothing in your repository changes. Files git ignores, such as node_modules, are not in the copy.' },
  { key: 'reviewBeforeMerge', group: 'safety', type: 'bool', default: false, label: 'Ask for a second review before merging', help: 'Merge warns when no second review has read the chat’s changes as they are now, or when it found blocking problems.' },

  { key: 'prAutoFix', group: 'safety', type: 'bool', default: false, label: 'Fix failing pull request checks and review comments', help: 'Send a failing GitHub check or a new review comment on a chat’s pull request back to Claude by itself. A chat can override this. Daily and per-chat spend limits, the watchdog and Stop everything still apply.' },
  { key: 'prAutoFixMax', group: 'safety', type: 'number', default: 3, min: 0, max: 20, step: 1, label: 'Automatic fixes per pull request', help: 'The most times the IDE sends a pull request’s failures or comments to Claude by itself.' },

  // Alerts
  { key: 'alertUrl', group: 'alerts', type: 'string', default: '', label: 'Alert address', help: 'Where alerts go: an ntfy topic URL (https://ntfy.sh/your-topic), a Slack or Discord webhook URL, or any URL that accepts a JSON POST. Empty turns alerts off. Anyone with the address can read the alerts.', placeholder: 'https://ntfy.sh/…' },
  { key: 'alertWhen', group: 'alerts', type: 'enum', default: 'away', options: [{ value: 'unattended', label: 'Unattended chats only', help: 'Scheduled runs and chats marked unattended.' }, { value: 'away', label: 'When I’m away', help: 'Any chat, while no IDE tab is open and visible, plus unattended chats always.' }, { value: 'always', label: 'Always', help: 'Every alert, even while you are looking.' }], label: 'Send alerts', help: 'Which chats alert.' },
  { key: 'alertDone', group: 'alerts', type: 'bool', default: true, label: 'Turn finished', help: 'A chat finished its turn or is waiting on you.' },
  { key: 'alertProblems', group: 'alerts', type: 'bool', default: true, label: 'Stops and failures', help: 'The watchdog stopped a turn, a turn failed, worktree setup or checks failed, or a pull request’s checks failed.' },
  { key: 'alertApprovalMin', group: 'alerts', type: 'number', default: 2, min: 0, max: 600, step: 1, unit: 'minutes', label: 'Approval waiting', help: 'Alert when an approval has waited this long. 0 alerts at once.' },
  { key: 'alertQuietHours', group: 'alerts', type: 'string', default: '', label: 'Quiet hours', help: 'Hours (server time) with no alerts, like 22-7. Empty means none.', placeholder: '22-7' },
  { key: 'alertActions', group: 'alerts', type: 'bool', default: false, label: 'Allow or deny from the alert', help: 'Approval alerts carry Allow and Deny: buttons in ntfy and push notifications, links to a confirm page in Slack, Discord and JSON. Each link answers one approval, once, within 6 hours, without logging in, so anyone who can read your alerts can use it. Dangerous commands only get Deny. Needs the IDE address below to be reachable from your phone.' },
  { key: 'publicUrl', group: 'alerts', type: 'string', default: '', label: 'IDE address for links', help: 'The address alerts link to, such as https://ide.example.com. Empty uses this server’s own address.', placeholder: 'http://127.0.0.1:4317' },

  // Editor
  { key: 'editor', group: 'workspace', type: 'enum', default: '', options: [{ value: '', label: 'None' }, { value: 'vscode', label: 'VS Code' }, { value: 'cursor', label: 'Cursor' }, { value: 'windsurf', label: 'Windsurf' }, { value: 'zed', label: 'Zed' }, { value: 'jetbrains', label: 'JetBrains IDEs' }, { value: 'custom', label: 'Custom URL' }], label: 'Open files in', help: 'Shows ↗ links that open a file at the right line in your editor, from changes, the file viewer, Review and check logs.' },
  { key: 'editorRemote', group: 'workspace', type: 'string', default: '', label: 'Editor SSH host', help: 'For VS Code or Cursor on another machine than this server: the SSH host name your editor connects to, so links open through Remote-SSH.', placeholder: 'my-server' },
  { key: 'editorUrl', group: 'workspace', type: 'string', default: '', label: 'Custom editor URL', help: 'For Custom URL: a link with {path} and {line}, such as subl://open?url=file://{path}&line={line}.', placeholder: 'myeditor://open?file={path}&line={line}' },
  { key: 'browserBin', group: 'workspace', type: 'string', default: '', label: 'Screenshot browser', help: 'Chrome, Chromium or Edge, used headless to take screenshots of a chat’s dev server for Claude. Empty finds one in the usual places.', placeholder: 'Found automatically' },
  { key: 'browseAnywhere', group: 'workspace', type: 'bool', default: false, label: 'Browse outside home', help: 'Let the folder picker in New chat show folders outside your home folder. It only ever lists folder names.' },

  // Account & usage
  { key: 'dailyBudgetUsd', group: 'account', type: 'number', default: 0, min: 0, max: 10000, step: 1, unit: 'USD', label: 'Daily budget', help: 'Warn when today’s estimated spend (chats, Prompt Miner, checks and commit messages) passes this. 0 means no budget.' },
  { key: 'dailyBudgetForecast', group: 'account', type: 'bool', default: true, label: 'Warn early when on pace to pass the budget', help: 'Send one alert a day, as soon as today’s pace points past the daily budget, instead of waiting until it is passed. Needs a daily budget.' },
  { key: 'dailyBudgetStop', group: 'account', type: 'bool', default: false, label: 'Stop new turns over budget', help: 'Once today’s spend passes the daily budget, refuse new messages until midnight (server time). Turns already running finish.' },

  // Prompt Miner
  { key: 'insightsAuto', group: 'miner', env: 'INSIGHTS', type: 'bool', default: true, envFalse: 'off', label: 'Write cards after every turn', help: 'Off: cards are written only when you press ↻. Each run is one extra Claude call.' },
  { key: 'insightsModel', group: 'miner', env: 'INSIGHTS_MODEL', type: 'string', default: 'claude-opus-5-5', suggestions: MODELS, label: 'Model', help: 'Model that writes the cards and the suggestions that come with them.' },
  { key: 'insightsTimeoutSec', group: 'miner', env: 'INSIGHTS_TIMEOUT_MS', envScale: 1 / 1000, type: 'number', default: 180, min: 10, max: 900, step: 10, unit: 'seconds', label: 'Time limit', help: 'Give up on a summary after this long.' },
  { key: 'insightsMaxChars', group: 'miner', env: 'INSIGHTS_MAX_CHARS', type: 'number', default: 120000, min: 5000, max: 2000000, step: 5000, unit: 'characters', label: 'Transcript sent per summary', help: 'Long chats keep every message you wrote and drop the oldest Claude replies to fit.' },

  // Suggestion cards
  { key: 'suggestTopic', group: 'suggest', env: 'SUGGEST_TOPIC', type: 'bool', default: true, envFalse: 'off', label: '🔀 New topic check', help: 'Checks each message after the first for a topic change. One extra Claude call per message.' },
  { key: 'suggestModel', group: 'suggest', env: 'SUGGEST_MODEL', type: 'string', default: '', suggestions: MODELS, label: 'New topic model', help: 'Empty uses the Prompt Miner model.', placeholder: 'Same as Prompt Miner' },
  { key: 'suggestClaudeMd', group: 'suggest', type: 'bool', default: true, label: '📝 Save to CLAUDE.md', help: 'Offer to save preferences you state or repeat.' },
  { key: 'suggestFollowUp', group: 'suggest', type: 'bool', default: true, label: '🧵 Loose ends', help: 'Offer to start side work in its own chat.' },
  { key: 'suggestNextStep', group: 'suggest', type: 'bool', default: true, label: '➡️ Next step', help: 'Offer the obvious next message.' },
  { key: 'suggestCompact', group: 'suggest', type: 'bool', default: true, label: '🗜 Compact', help: 'Offer to compact when context passes the threshold below.' },
  { key: 'compactAtPct', group: 'suggest', env: 'SUGGEST_COMPACT_AT', envScale: 100, type: 'number', default: 50, min: 10, max: 95, step: 5, unit: '%', label: 'Compact threshold', help: 'Context share at which the Compact card appears.' },

  // Workspace
  { key: 'machineName', group: 'workspace', env: 'MACHINE_NAME', type: 'string', default: '', placeholder: os.hostname().split('.')[0], label: 'Machine name', help: 'Shown in the top bar.' },
  { key: 'defaultCwd', group: 'workspace', env: 'IDE_DEFAULT_CWD', type: 'path', default: '', placeholder: process.cwd(), label: 'Default folder for new chats', help: 'Used when you start a chat without choosing a folder.' },
  { key: 'worktreeDefault', group: 'workspace', type: 'bool', default: false, label: 'Give new chats their own worktree', help: 'Each new chat in a git repo works on its own branch in a separate checkout, so parallel chats never touch the same files. You can still choose per chat.' },
  { key: 'notify', group: 'workspace', type: 'bool', default: true, label: 'Desktop notifications', help: 'Tell you when a chat finishes, asks a question or needs an approval while you are looking elsewhere. Your browser asks for permission the first time.' },
  { key: 'terminal', group: 'workspace', type: 'bool', default: true, label: 'Terminal', help: 'A terminal under the chat (Ctrl+`) that runs commands with bash in the chat’s folder, one at a time. Turn it off if the IDE is reachable by people who should not run commands.' },
  { key: 'schedulesPaused', group: 'workspace', type: 'bool', default: false, label: 'Pause scheduled chats', help: 'Skip every scheduled run until you turn this off. Each skipped run leaves a note in its chat.' },
  { key: 'staleHours', group: 'workspace', type: 'number', default: 6, min: 1, max: 720, step: 1, unit: 'hours', label: 'Stale after', help: 'Chats idle this long move to Stale.' },
  { key: 'closedHours', group: 'workspace', type: 'number', default: 24, min: 1, max: 720, step: 1, unit: 'hours', label: 'Keep closed chats listed for', help: 'How long closed chats stay under Recently closed.' },
  { key: 'demo', group: 'workspace', env: 'DEMO', type: 'bool', default: false, label: 'Demo mode', help: 'Every chat gets scripted replies and no Claude calls are made. Turning it on with no chats adds sample chats; turning it off removes them and leaves your own chats alone. Useful for trying the IDE.' },

  // Remote access
  { key: 'passwordHash', group: 'remote', type: 'secret', default: '', label: 'Password', help: 'Needed to open the IDE from any browser, this one included. Set it before listening on a network address. At least 8 characters; only a salted hash is stored. IDE_PASSWORD sets one from the environment.' },

  // Server (read at launch)
  { key: 'port', group: 'server', env: 'PORT', type: 'number', default: 4317, launch: true, label: 'Port', help: 'Set with PORT when starting the server.' },
  { key: 'host', group: 'server', env: 'HOST', type: 'string', default: '127.0.0.1', launch: true, label: 'Listen address', help: 'Set with HOST when starting the server. Keep 127.0.0.1 unless you add authentication. Other machines also need their address in IDE_ALLOWED_HOSTS.' },
  { key: 'dataDir', group: 'server', env: 'IDE_DATA_DIR', type: 'path', default: DATA_DIR, launch: true, label: 'Data folder', help: 'Set with IDE_DATA_DIR when starting the server. Holds chats and these settings.' },
];

const GROUPS = [
  { id: 'claude', label: 'Claude Code', icon: '✳' },
  { id: 'ccfiles', label: 'Claude Code files', icon: '📄' },
  { id: 'account', label: 'Account & usage', icon: '◎' },
  { id: 'safety', label: 'Safety & watchdog', icon: '🛡' },
  { id: 'alerts', label: 'Alerts', icon: '🔔' },
  { id: 'miner', label: 'Prompt Miner', icon: '⛏' },
  { id: 'suggest', label: 'Suggestion cards', icon: '🃏' },
  { id: 'workspace', label: 'Workspace', icon: '▦' },
  { id: 'remote', label: 'Remote access', icon: '🔑' },
  { id: 'server', label: 'Server & data', icon: '⚙' },
];

const byKey = new Map(SETTINGS.map((s) => [s.key, s]));
let saved = null;

function loadSaved() {
  if (saved) return saved;
  try {
    saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
  } catch {
    saved = {};
  }
  return saved;
}

function fromEnv(def) {
  if (!def.env || process.env[def.env] === undefined || process.env[def.env] === '') return undefined;
  const raw = process.env[def.env];
  if (def.type === 'bool') return def.envFalse ? raw !== def.envFalse : !/^(0|false|off|no)$/i.test(raw);
  if (def.type === 'number') {
    const n = Number(raw) * (def.envScale || 1);
    return Number.isFinite(n) ? n : undefined;
  }
  return raw;
}

// Value and where it came from: saved | env | default.
function cliOverrides() {
  try {
    const o = JSON.parse(process.env.IDE_CLI_OVERRIDES || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}
function resolve(key) {
  const def = byKey.get(key);
  if (!def) throw new Error(`Unknown setting ${key}`);
  // Command-line flags (--demo, --claude) win over saved settings for this run.
  const cli = cliOverrides();
  if (Object.prototype.hasOwnProperty.call(cli, key)) return { value: cli[key], source: 'cli' };
  const s = loadSaved();
  if (!def.launch && Object.prototype.hasOwnProperty.call(s, key)) return { value: s[key], source: 'saved' };
  const e = fromEnv(def);
  if (e !== undefined) return { value: e, source: 'env' };
  return { value: def.default, source: 'default' };
}

function get(key) {
  return resolve(key).value;
}

// Check and coerce one value. Returns the clean value or throws with a message to show.
function validate(def, value) {
  if (def.launch) throw new Error(`${def.label} is set when the server starts`);
  switch (def.type) {
    case 'bool':
      if (typeof value !== 'boolean') throw new Error(`${def.label} must be on or off`);
      return value;
    case 'number': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error(`${def.label} must be a number`);
      if (def.min !== undefined && n < def.min) throw new Error(`${def.label} must be at least ${def.min}`);
      if (def.max !== undefined && n > def.max) throw new Error(`${def.label} must be at most ${def.max}`);
      return n;
    }
    case 'enum':
      if (!def.options.some((o) => o.value === value)) throw new Error(`${def.label} must be one of: ${def.options.map((o) => o.label).join(', ')}`);
      return value;
    case 'secret': {
      const v = String(value ?? '');
      if (v.length < 8) throw new Error(`${def.label} must be at least 8 characters`);
      if (v.length > 200) throw new Error(`${def.label} is too long`);
      return require('./auth').hash(v);
    }
    case 'path': {
      const v = String(value ?? '').trim();
      if (v && !path.isAbsolute(v)) throw new Error(`${def.label} must be an absolute path`);
      if (v && !(fs.existsSync(v) && fs.statSync(v).isDirectory())) throw new Error(`Folder not found: ${v}`);
      return v;
    }
    default: {
      let v = String(value ?? '').trim();
      if (def.key === 'claudeBin') v = v.replace(/^"(.*)"$/, '$1').trim(); // Explorer's "Copy as path" adds quotes
      if (v.length > 500) throw new Error(`${def.label} is too long`);
      if (def.key === 'claudeBin' && !v) throw new Error('Claude Code command cannot be empty');
      if (/[\r\n\0]/.test(v)) throw new Error(`${def.label} must be one line`);
      return v;
    }
  }
}

function persist(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  // Owner-only: the file can hold the login password's hash.
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, FILE);
}

// Apply a patch of { key: value }; a value of null resets that key. All or nothing.
function update(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Expected an object of settings');
  const s = loadSaved();
  const next = { ...s };
  for (const [key, value] of Object.entries(patch)) {
    const def = byKey.get(key);
    if (!def) throw new Error(`Unknown setting ${key}`);
    if (value === null) {
      if (def.launch) throw new Error(`${def.label} is set when the server starts`);
      delete next[key];
    } else next[key] = validate(def, value);
  }
  // Write first: if the disk refuses, the running server keeps the old values too.
  try {
    persist(next);
  } catch (e) {
    throw new Error(`Could not save settings to ${FILE}: ${e.code || e.message}`);
  }
  saved = next;
  return describe();
}

// What the Settings page needs: definitions plus current values and sources.
function describe() {
  return {
    groups: GROUPS,
    settings: SETTINGS.map((def) => {
      const { value, source } = resolve(def.key);
      const { default: dflt, ...rest } = def;
      if (def.type === 'secret') {
        // Never send the hash to the browser; say only whether one is set.
        const envSet = def.key === 'passwordHash' && !!process.env.IDE_PASSWORD;
        return { ...rest, defaultValue: '', value: '', isSet: !!value || envSet, source: value ? 'saved' : envSet ? 'env' : 'default', env: envSet ? 'IDE_PASSWORD' : undefined, envSet };
      }
      return { ...rest, defaultValue: dflt, value, source, envSet: fromEnv(def) !== undefined };
    }),
  };
}

// Settings the browser uses outside the Settings page.
function clientValues() {
  return { staleHours: get('staleHours'), closedHours: get('closedHours'), demo: get('demo'), worktreeDefault: get('worktreeDefault'), notify: get('notify'), terminal: get('terminal'), schedulesPaused: get('schedulesPaused'), snapshots: get('snapshots'), chatModel: get('chatModel'), chatEffort: get('chatEffort'), permissionMode: get('permissionMode'), dailyBudgetStop: get('dailyBudgetStop'), chatBudgetUsd: get('chatBudgetUsd'), unattendedMode: get('unattendedMode'), unattendedRequireWorktree: get('unattendedRequireWorktree'), unattendedNoSnapshot: get('unattendedNoSnapshot'), browseAnywhere: get('browseAnywhere'), reviewBeforeMerge: get('reviewBeforeMerge'), mergePreflight: get('mergePreflight'), editor: get('editor'), editorRemote: get('editorRemote'), editorUrl: get('editorUrl'), alerts: !!get('alertUrl'), models: MODELS };
}

// For tests.
function _reset() {
  saved = null;
}

module.exports = { get, resolve, update, describe, clientValues, validate, SETTINGS, GROUPS, FILE, _reset };
