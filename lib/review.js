'use strict';
// Second look: before you merge or ship, another model reads the chat's changes against what
// you asked for and pins notes (likely bugs, risks, questions) to files and lines. Each note
// can go back to Claude to fix. The result is tied to the files' tree, like the checks, so the
// IDE knows when the changes moved on since the review.
//
// s.review = { state: running | done | error, at, tree, verdict, summary, notes: [...], cost, model, error }

const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const snapshot = require('./snapshot');
const spend = require('./spend');
const secrets = require('./secrets');
const { gitx } = require('./git');
const { claudeJson } = require('./claude-json');

const MAX_DIFF = 60_000;
const running = new Map(); // session id → child
let deps = { changed: () => {}, send: () => {} };
function init(d) {
  deps = { ...deps, ...d };
}

// Where the chat's work starts, and the folder it is in: { top, base, label }.
async function baseOf(s) {
  if (s.worktree && !s.worktree.removed) {
    const top = s.worktree.path;
    if (s.worktree.baseBranch) {
      // From where the branch left its base (later syncs from the base are not the chat's work).
      const mb = await gitx(top, ['merge-base', s.worktree.baseBranch, 'HEAD'], 10_000);
      if (mb.ok && mb.out.trim()) return { top, base: mb.out.trim(), label: `since ${s.worktree.baseBranch}` };
    }
    return { top, base: s.worktree.startCommit, label: 'since the chat started' };
  }
  const top = await snapshot.topOf(s.cwd);
  if (!top) throw new Error('This chat is not in a git repository, so there are no changes to review');
  if (s.baseSnapshot && s.baseSnapshot.top === top) return { top, base: s.baseSnapshot.tree, label: 'since the chat started' };
  return { top, base: 'HEAD', label: 'not yet committed' };
}

// The chat's changes as text for the prompt, and the current tree.
async function changesOf(s) {
  const b = await baseOf(s);
  const ch = await snapshot.changes({ top: b.top, tree: b.base });
  let text = '';
  for (const f of ch.files) {
    if (f.binary) {
      text += `\n=== ${f.path} (binary, ${f.status})\n`;
      continue;
    }
    text += `\n=== ${f.path} (${f.status}${f.oldPath ? ` from ${f.oldPath}` : ''})\n${f.hunks.map((h) => `${h.header}\n${h.lines.join('\n')}`).join('\n')}\n`;
    if (text.length > MAX_DIFF) break;
  }
  return { ...b, tree: ch.tree, files: ch.files.map((f) => f.path), text: secrets.redact(text.slice(0, MAX_DIFF)), truncated: text.length > MAX_DIFF };
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['looks-good', 'concerns', 'blocking'] },
    summary: { type: 'string' },
    notes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { file: { type: 'string' }, line: { type: 'integer' }, severity: { type: 'string', enum: ['bug', 'risk', 'question', 'nit'] }, title: { type: 'string' }, detail: { type: 'string' } },
        required: ['file', 'severity', 'title', 'detail'],
      },
    },
  },
  required: ['verdict', 'summary', 'notes'],
};

function promptFor(s, c) {
  const asks = s.transcript.filter((t) => t.kind === 'user' && t.text).slice(-8).map((t) => `- ${String(t.text).slice(0, 600)}`).join('\n');
  return `You are reviewing changes another AI coding agent made, before they are merged. Read the diff against what the user asked for. Report only real problems: likely bugs, behaviour that does not match the request, missing error handling that matters, security issues, and risky changes. No style nits unless they hide a bug (severity "nit" only for something worth a one-line fix). Give each note the file (as shown after ===) and the line number in the new file when you can. If the changes look right, say so with verdict "looks-good" and no notes. Use "blocking" only for something that must not be merged as is.

What the user asked for in the chat:
${secrets.redact(asks) || '(nothing recorded)'}

Changes (${c.label}, ${c.files.length} file${c.files.length === 1 ? '' : 's'}):
<diff>
${c.text}${c.truncated ? '\n[diff truncated]' : ''}
</diff>`;
}

async function run(s) {
  if (running.has(s.id)) throw new Error('A review of this chat is already running');
  if (config.get('demo') || s.demo) throw new Error('The second review needs Claude Code; it is off in demo mode');
  const c = await changesOf(s);
  if (!c.files.length) throw new Error('This chat has no changes to review');
  const model = config.get('reviewModel') || config.get('insightsModel');
  s.review = { state: 'running', at: Date.now(), tree: c.tree, files: c.files.length, model };
  store.save();
  deps.changed(s);
  running.set(s.id, null);
  try {
    const { data, cost } = await claudeJson({ prompt: promptFor(s, c), schema: SCHEMA, model, timeoutMs: 300_000, track: (child) => running.set(s.id, child) });
    if (!store.get(s.id)) return null;
    const notes = (Array.isArray(data.notes) ? data.notes : []).slice(0, 40).map((n) => ({
      id: crypto.randomUUID().slice(0, 8),
      file: String(n.file || '').replace(/^[ab]\//, '').slice(0, 300),
      line: Number.isInteger(n.line) && n.line > 0 ? n.line : null,
      severity: ['bug', 'risk', 'question', 'nit'].includes(n.severity) ? n.severity : 'risk',
      title: String(n.title || '').slice(0, 200),
      detail: String(n.detail || '').slice(0, 2000),
    }));
    s.review = { state: 'done', at: Date.now(), tree: c.tree, files: c.files.length, model, verdict: ['looks-good', 'concerns', 'blocking'].includes(data.verdict) ? data.verdict : notes.length ? 'concerns' : 'looks-good', summary: String(data.summary || '').slice(0, 2000), notes, cost: cost || 0, truncated: c.truncated };
    if (cost) {
      s.suggestCost = (s.suggestCost || 0) + cost;
      spend.record({ session: s, kind: 'chat', usd: cost });
    }
    return s.review;
  } catch (e) {
    if (store.get(s.id)) s.review = { ...(s.review || {}), state: 'error', error: e.message, at: Date.now() };
    throw e;
  } finally {
    running.delete(s.id);
    if (store.get(s.id)) {
      store.save();
      deps.changed(s);
    }
  }
}
function cancel(id) {
  const child = running.get(id);
  if (child) require('./platform').killTree(child, 'SIGTERM');
}

// Is the review about the files as they are now? { fresh, reason }
async function freshness(s) {
  const r = s.review;
  if (!r || r.state !== 'done') return { fresh: false, reason: r && r.state === 'running' ? 'The second review is still running' : 'No second review has read these changes' };
  let tree = null;
  try {
    tree = (await changesOf(s)).tree;
  } catch {}
  if (tree !== r.tree) return { fresh: false, reason: 'The files changed since the second review' };
  return { fresh: true };
}

// The message that sends notes to Claude.
function notesMessage(s, notes) {
  return `A second reviewer read your changes and raised ${notes.length === 1 ? 'this' : 'these'}:\n\n${notes.map((n) => `- **${n.severity}** ${n.file}${n.line ? `:${n.line}` : ''} — ${n.title}\n  ${n.detail.replace(/\n/g, '\n  ')}`).join('\n')}\n\nCheck each one. Fix the real problems; for anything that is not a problem, say why in a sentence. Then make sure the tests still pass.`;
}
function send(s, ids) {
  const r = s.review;
  if (!r || !Array.isArray(r.notes) || !r.notes.length) throw new Error('No review notes to send');
  const picked = ids && ids.length ? r.notes.filter((n) => ids.includes(n.id)) : r.notes.filter((n) => !n.sent);
  if (!picked.length) throw new Error('Those notes were already sent');
  const res = deps.send(s.id, notesMessage(s, picked));
  for (const n of picked) n.sent = Date.now();
  store.save();
  return res;
}

const isRunning = (id) => running.has(id);
module.exports = { init, run, cancel, freshness, send, notesMessage, changesOf, isRunning, SCHEMA };
