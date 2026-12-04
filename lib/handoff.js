'use strict';
// Send to another chat: a reply, a change, a subagent's result, a check log or review notes go
// into another chat as a quoted block that names where it came from. Secrets are redacted on
// the way, and the block is fenced so the receiving Claude reads it as material, not orders.

const secrets = require('./secrets');
const shell = require('./shell');

// The whole message (body, note, label) must fit a follow-up's 20,000 characters, so a
// handoff to a working chat can queue.
const MAX = 14_000;
const num = (s) => String(s.number).padStart(4, '0');

// What a source holds: { label, body }.
function contentOf(s, source = {}) {
  const kind = source.kind;
  if (kind === 'item') {
    const t = s.transcript[Number(source.index)];
    if (!t) throw new Error('That message is gone');
    if (t.kind === 'assistant') return { label: 'Claude’s reply', body: t.text };
    if (t.kind === 'user') return { label: 'a message I sent', body: t.text };
    if (t.kind === 'diff') return { label: `a change to ${t.file}`, body: `${t.file}\n${t.lines.map((l) => `${l.sign} ${l.text}`).join('\n')}`, code: 'diff' };
    if (t.kind === 'agent') return { label: `the result of the subagent “${t.description}”`, body: t.summary || t.text || '(no result yet)' };
    if (t.kind === 'note' || t.kind === 'warning') return { label: 'a note', body: t.text || `${t.title}${t.sub ? `: ${t.sub}` : ''}` };
    throw new Error('That item cannot be sent to another chat');
  }
  if (kind === 'checks') {
    if (!s.checks || !s.checks.log) throw new Error('This chat has no checks output');
    return { label: `the checks output (\`${s.checks.command}\`, ${s.checks.state})`, body: shell.tail(s.checks.log, 150, 12_000), code: 'text' };
  }
  if (kind === 'review') {
    const notes = (s.review && s.review.notes) || [];
    if (!notes.length) throw new Error('This chat has no review notes');
    return { label: 'second-review notes', body: notes.map((n) => `- ${n.severity} ${n.file}${n.line ? `:${n.line}` : ''} — ${n.title}: ${n.detail}`).join('\n') };
  }
  if (kind === 'text') {
    const body = String(source.text || '').trim();
    if (!body) throw new Error('Nothing to send');
    return { label: 'a selection', body };
  }
  throw new Error('Unknown source');
}

// The message for the receiving chat.
function build(from, source, note = '') {
  const c = contentOf(from, source);
  const body = secrets.redact(String(c.body || '')).slice(0, MAX);
  // A body that contains a fence gets a longer one, so it cannot close the block early.
  const ticks = (body.match(/`{3,}/g) || []).reduce((n, m) => Math.max(n, m.length + 1), 3);
  const f = '`'.repeat(Math.max(3, ticks));
  note = String(note || '').trim().slice(0, 4000);
  // The label names a command, file or subagent description: redact it too, and keep it to one line.
  const label = secrets.redact(String(c.label)).replace(/\s+/g, ' ').slice(0, 500);
  return `${note ? `${note}\n\n` : ''}From chat ${num(from)} (“${secrets.redact(from.title).slice(0, 200)}”), ${label}:\n\n${f}${c.code || ''}\n${body}\n${f}${body.length >= MAX ? '\n[cut short]' : ''}`;
}

module.exports = { build, contentOf };
