'use strict';
// Pure helpers that turn Claude Code stream-json events into transcript items.
// Kept free of I/O so they can be unit tested.

const path = require('path');

function short(s, n = 90) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// One human-readable line for a tool call, in the style "Read theme colors".
function describeTool(name, input = {}) {
  const file = input.file_path || input.path || input.notebook_path;
  const base = file ? path.basename(String(file)) : '';
  switch (name) {
    case 'Bash':
      return short(input.description || input.command);
    case 'Read':
      return `Read ${base || 'file'}`;
    case 'Write':
      return `Wrote ${base || 'file'}`;
    case 'Edit':
    case 'MultiEdit':
      return `Edited ${base || 'file'}`;
    case 'NotebookEdit':
      return `Edited notebook ${base}`;
    case 'Grep':
      return `Searched for “${short(input.pattern, 40)}”`;
    case 'Glob':
      return `Listed ${short(input.pattern, 40)}`;
    case 'WebFetch':
      return `Fetched ${short(input.url, 60)}`;
    case 'WebSearch':
      return `Searched the web: ${short(input.query, 50)}`;
    case 'Task':
    case 'Agent':
      return `Agent: ${short(input.description || input.prompt, 60)}`;
    case 'TodoWrite':
      return 'Updated the to-do list';
    default:
      return short(`${name} ${input.description || ''}`);
  }
}

// Category used for the step group's summary label ("Ran commands", "Read files"…).
function toolVerb(name) {
  if (name === 'Bash') return 'Ran commands';
  if (name === 'Read' || name === 'Grep' || name === 'Glob') return 'Read files';
  if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') return 'Edited files';
  if (name === 'WebFetch' || name === 'WebSearch') return 'Browsed';
  if (name === 'Task' || name === 'Agent') return 'Ran agents';
  return 'Used tools';
}

function groupLabel(verbs) {
  const uniq = [...new Set(verbs)];
  return uniq.length === 1 ? uniq[0] : 'Worked';
}

// Build a compact diff (+/- lines) from an Edit/Write tool input.
function diffFromTool(name, input = {}, cwd = null) {
  let file = input.file_path || input.notebook_path;
  if (!file) return null;
  if (cwd && path.isAbsolute(String(file))) {
    const rel = path.relative(cwd, String(file)).split(path.sep).join('/');
    if (!rel.startsWith('..')) file = rel;
  }
  const lines = [];
  const push = (sign, text) =>
    String(text ?? '')
      .replace(/\n$/, '')
      .split('\n')
      .slice(0, 12)
      .forEach((l) => lines.push({ sign, text: l }));
  if (name === 'Edit') {
    push('-', input.old_string);
    push('+', input.new_string);
  } else if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    input.edits.slice(0, 3).forEach((e) => {
      push('-', e.old_string);
      push('+', e.new_string);
    });
  } else if (name === 'Write') {
    push('+', input.content);
  } else return null;
  return { kind: 'diff', file: String(file), lines: lines.slice(0, 24) };
}

// Context window in use, from a message's usage block.
function contextFromUsage(usage) {
  if (!usage) return null;
  const used =
    (usage.input_tokens || 0) +
    (usage.cache_read_input_tokens || 0) +
    (usage.cache_creation_input_tokens || 0);
  return {
    used,
    cacheReused: usage.cache_read_input_tokens || 0,
    fresh: (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
    out: usage.output_tokens || 0,
  };
}

// Questions Claude asked in its final reply: lines/sentences ending with "?".
function countQuestions(text) {
  if (!text) return 0;
  const parts = String(text)
    .replace(/```[\s\S]*?```/g, '')
    .split(/(?<=[?.!])\s+|\n/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith('?'));
  return parts.length;
}

// A numbered menu at the end of a reply ("1. Push …  2. Wait …") becomes a choice card.
function extractChoice(text) {
  if (!text) return null;
  const lines = String(text).trim().split('\n').map((l) => l.trim());
  const opts = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^(\d+)[.)]\s+(.+)$/);
    if (m) opts.unshift({ key: m[1], label: m[2].replace(/\*\*/g, '') });
    else if (opts.length && lines[i] !== '') break;
  }
  if (opts.length < 2) return null;
  return { options: opts, sends: `${opts[0].key} — ${short(opts[0].label, 60)}` };
}

// What an approval card shows about the call: the command, a diff, a plan or the raw input.
function approvalDetail(name, input = {}, cwd = null) {
  const clip = (t, n = 2000) => (String(t ?? '').length > n ? String(t).slice(0, n) + '\n…' : String(t ?? ''));
  if (name === 'Bash') return { kind: 'command', text: clip(input.command) };
  const diff = diffFromTool(name, input, cwd);
  if (diff) return { kind: 'diff', file: diff.file, lines: diff.lines };
  if (name === 'ExitPlanMode' && input.plan) return { kind: 'text', text: clip(input.plan, 6000) };
  if (name === 'WebFetch' || name === 'WebSearch') return { kind: 'text', text: clip(input.url || input.query) };
  const keys = Object.keys(input);
  return keys.length ? { kind: 'json', text: clip(JSON.stringify(input, null, 2)) } : null;
}

// The same call phrased as a request, for approval cards ("Write color.txt", "Run npm test").
function requestText(name, input = {}) {
  const file = input.file_path || input.path || input.notebook_path;
  const base = file ? path.basename(String(file)) : '';
  switch (name) {
    case 'Bash':
      return `Run ${short(input.description || input.command, 80)}`;
    case 'Write':
      return `Write ${base || 'a file'}`;
    case 'Edit':
    case 'MultiEdit':
      return `Edit ${base || 'a file'}`;
    case 'NotebookEdit':
      return `Edit notebook ${base}`;
    case 'Read':
      return `Read ${base || 'a file'}`;
    case 'WebFetch':
      return `Fetch ${short(input.url, 70)}`;
    case 'WebSearch':
      return `Search the web for “${short(input.query, 50)}”`;
    case 'ExitPlanMode':
      return 'Start working on the plan';
    default:
      return describeTool(name, input);
  }
}

// Plain words for the CLI's permission_suggestions, shown on the "Always" button.
const WHERE = { session: 'for the rest of this chat', localSettings: 'in this project, just for you', projectSettings: 'in this project, for everyone', userSettings: 'in every project' };
function suggestionText(suggestions) {
  if (!Array.isArray(suggestions) || !suggestions.length) return '';
  const parts = suggestions.map((x) => {
    const where = WHERE[x.destination] || '';
    if (x.type === 'setMode') return `switch to ${x.mode === 'acceptEdits' ? 'accepting edits' : x.mode} ${where}`.trim();
    if (x.type === 'addRules' && Array.isArray(x.rules)) {
      const rules = x.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');
      return `${x.behavior === 'deny' ? 'deny' : 'allow'} ${rules} ${where}`.trim();
    }
    if (x.type === 'addDirectories' && Array.isArray(x.directories)) return `allow access to ${x.directories.join(', ')} ${where}`.trim();
    return `${x.type} ${where}`.trim();
  });
  const t = parts.join('; ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Local dev-server ports mentioned in text ("http://localhost:5173", "127.0.0.1:3000").
function findPorts(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/\b(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})\b/g)) {
    const port = Number(m[1]);
    if (port >= 1024 && port <= 65535 && !out.includes(port)) out.push(port);
  }
  return out;
}

// Claude's to-do list, from TodoWrite (the whole list each time) or TaskCreate / TaskUpdate.
// todos: [{ id, content, status: pending | in_progress | completed, activeForm }]
function applyTodoTool(todos, name, input = {}) {
  const norm = (st) => (st === 'in_progress' || st === 'completed' ? st : st === 'done' ? 'completed' : 'pending');
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    return input.todos.filter((t) => t && typeof t === 'object').slice(0, 100).map((t, i) => ({ id: String(t.id || i + 1), content: short(t.content || t.subject || '', 200), status: norm(t.status), activeForm: short(t.activeForm || '', 200) }));
  }
  if (name === 'TaskCreate') {
    const next = [...todos, { id: null, content: short(input.subject || input.title || input.description || 'Task', 200), status: 'pending', activeForm: short(input.activeForm || '', 200) }];
    return next.slice(-100);
  }
  if (name === 'TaskUpdate' && input.taskId !== undefined) {
    return todos
      .map((t) => (t.id === String(input.taskId) ? { ...t, status: input.status ? norm(input.status) : t.status, content: input.subject ? short(input.subject, 200) : t.content, activeForm: input.activeForm ? short(input.activeForm, 200) : t.activeForm } : t))
      .filter((t) => !(t.id === String(input.taskId) && input.status === 'deleted'));
  }
  return null;
}

module.exports = {
  approvalDetail,
  requestText,
  suggestionText,
  short,
  describeTool,
  toolVerb,
  groupLabel,
  diffFromTool,
  contextFromUsage,
  countQuestions,
  extractChoice,
  findPorts,
  applyTodoTool,
};
