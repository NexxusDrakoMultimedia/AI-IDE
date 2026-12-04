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
    const rel = path.relative(cwd, String(file));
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

module.exports = {
  short,
  describeTool,
  toolVerb,
  groupLabel,
  diffFromTool,
  contextFromUsage,
  countQuestions,
  extractChoice,
};
