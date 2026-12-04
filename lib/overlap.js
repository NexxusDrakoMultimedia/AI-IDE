'use strict';
// Overlaps: chats in the same repository that edited the same files. Edits come from the diff
// items in each transcript (Edit, MultiEdit and Write calls), counted since the chat last
// merged, and paths are taken relative to the chat's own checkout, so a file edited in two
// worktrees of one repository counts as the same file.

const path = require('path');
const fs = require('fs');
const repoconf = require('./repoconf');
const snapshot = require('./snapshot');

const cache = new Map(); // cwd → { main, top, at }
async function where(cwd) {
  const c = cache.get(cwd);
  if (c && Date.now() - c.at < 60_000) return c;
  const v = { main: await repoconf.mainTop(cwd), top: await snapshot.topOf(cwd).catch(() => null), at: Date.now() };
  cache.set(cwd, v);
  return v;
}

// The real path, with Windows short names (RUNNER~1) expanded; for a missing file, its
// nearest existing folder's real path plus the rest.
function real(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = up;
    }
  }
  return path.resolve(p);
}

// Files a chat edited (relative to its checkout's top), since its last merge.
function editedFiles(s, top) {
  top = real(top);
  const base = real(s.cwd);
  let from = 0;
  s.transcript.forEach((t, i) => {
    if (t.kind === 'note' && /^Merged \d+ commit/.test(t.text || '')) from = i + 1;
  });
  const files = new Set();
  for (const t of s.transcript.slice(from)) {
    const diffs = t.kind === 'diff' ? [t] : t.kind === 'agent' && t.diffs ? t.diffs : [];
    for (const d of diffs) {
      const abs = path.isAbsolute(d.file) ? real(d.file) : path.resolve(base, d.file);
      const rel = path.relative(top, abs).split(path.sep).join('/');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) files.add(rel);
    }
  }
  return files;
}

const related = (a, b) => (a.forkOf && a.forkOf.id === b.id) || (b.forkOf && b.forkOf.id === a.id);

// { [sessionId]: [{ id, number, title, files: [..] }] } for the open chats that overlap.
async function compute(sessions) {
  const open = sessions.filter((s) => !s.demo && !s.archived && s.status !== 'closed' && !(s.worktree && s.worktree.removed) && s.cwd && fs.existsSync(s.cwd));
  const info = [];
  for (const s of open) {
    if (!s.transcript.some((t) => t.kind === 'diff' || (t.kind === 'agent' && t.diffs))) continue;
    const w = await where(s.cwd);
    if (!w.main || !w.top) continue;
    const files = editedFiles(s, w.top);
    if (files.size) info.push({ s, main: w.main, files });
  }
  const out = {};
  for (let i = 0; i < info.length; i++) {
    for (let j = i + 1; j < info.length; j++) {
      const a = info[i];
      const b = info[j];
      if (a.main !== b.main || related(a.s, b.s)) continue;
      const shared = [...a.files].filter((f) => b.files.has(f)).sort();
      if (!shared.length) continue;
      (out[a.s.id] ||= []).push({ id: b.s.id, number: b.s.number, title: b.s.title, files: shared.slice(0, 20), more: Math.max(0, shared.length - 20) });
      (out[b.s.id] ||= []).push({ id: a.s.id, number: a.s.number, title: a.s.title, files: shared.slice(0, 20), more: Math.max(0, shared.length - 20) });
    }
  }
  return out;
}

module.exports = { compute, editedFiles };
