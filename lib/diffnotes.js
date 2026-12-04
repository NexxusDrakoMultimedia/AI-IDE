'use strict';
// Inline comments on a chat's changes, like a local pull request review: click a line in
// "Review all changes", write what is wrong, and send every comment to Claude in one message
// (or, while Claude is working, queue it as a follow-up).
//
// s.diffNotes = [{ id, file, line, side: 'new' | 'old', code, text, at }]

const crypto = require('crypto');
const secrets = require('./secrets');

const MAX = 50;

function add(s, { file, line, side, code, text }) {
  file = String(file || '').replace(/\\/g, '/').trim();
  text = String(text || '').trim();
  if (!file || file.length > 500 || /[\0\r\n]/.test(file)) throw new Error('Which file is the comment on?');
  if (!text) throw new Error('Write the comment');
  if (text.length > 4000) throw new Error('That comment is too long (4,000 characters at most)');
  const n = Number(line);
  const list = (s.diffNotes ||= []);
  if (list.length >= MAX) throw new Error(`At most ${MAX} comments: send these first`);
  const note = { id: crypto.randomUUID().slice(0, 8), file, line: Number.isInteger(n) && n > 0 ? n : null, side: side === 'old' ? 'old' : 'new', code: String(code || '').slice(0, 300), text, at: Date.now() };
  list.push(note);
  return note;
}
function edit(s, id, text) {
  const n = (s.diffNotes || []).find((x) => x.id === id);
  if (!n) throw new Error('That comment is gone');
  text = String(text || '').trim();
  if (!text) throw new Error('Write the comment');
  if (text.length > 4000) throw new Error('That comment is too long (4,000 characters at most)');
  n.text = text;
  return n;
}
function remove(s, id) {
  s.diffNotes = (s.diffNotes || []).filter((x) => x.id !== id);
}

// The message for Claude, grouped by file in line order. Secrets in quoted code are masked.
function message(s) {
  const notes = s.diffNotes || [];
  if (!notes.length) throw new Error('No comments to send');
  const byFile = new Map();
  for (const n of notes) byFile.set(n.file, [...(byFile.get(n.file) || []), n]);
  const parts = [...byFile].map(([file, list]) => {
    list.sort((a, b) => (a.line || 0) - (b.line || 0));
    return `\`${file}\`\n${list.map((n) => `- ${n.line ? `${n.side === 'old' ? 'removed ' : ''}line ${n.line}` : 'the file'}${n.code ? ` (\`${secrets.redact(n.code.trim()).replace(/`/g, "'").slice(0, 160)}\`)` : ''}: ${n.text.replace(/\n/g, '\n  ')}`).join('\n')}`;
  });
  return `I reviewed your changes and left ${notes.length === 1 ? 'a comment' : `${notes.length} comments`}. Address each one: change the code where I am right, and if you disagree with one, say why instead of changing it. Line numbers are in the current file unless marked as removed lines.\n\n${parts.join('\n\n')}`;
}

module.exports = { add, edit, remove, message, MAX };
