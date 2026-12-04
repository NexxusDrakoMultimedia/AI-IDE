'use strict';
// Read a file for the viewer, with the lines changed since the last commit.
// Only files inside a chat's folder (or its repository) can be read.

const fs = require('fs');
const path = require('path');
const { gitx } = require('./git');

const MAX = 1024 * 1024;
// .native also expands Windows short names (C:\\Users\\RUNNER~1), so paths from git, the
// browser and the chat's folder compare equal.
const realpath = (p) => fs.realpathSync.native(p);
const LANG = { js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js', json: 'json', css: 'css', html: 'html', htm: 'html', md: 'md', py: 'py', rb: 'rb', go: 'go', rs: 'rs', java: 'java', kt: 'java', swift: 'swift', c: 'c', h: 'c', cc: 'c', cpp: 'c', cs: 'java', sh: 'sh', bash: 'sh', zsh: 'sh', yml: 'yaml', yaml: 'yaml', toml: 'yaml', sql: 'sql', php: 'php' };

async function rootsOf(s) {
  const roots = [];
  if (s.cwd && fs.existsSync(s.cwd)) {
    roots.push(realpath(s.cwd));
    const top = await gitx(s.cwd, ['rev-parse', '--show-toplevel'], 4000);
    if (top.ok && top.out.trim()) roots.push(realpath(top.out.trim()));
  }
  return roots;
}

// Changed line numbers (in the current file) from `git diff -U0 HEAD`.
function changedLines(diff) {
  const added = new Set();
  const removedAt = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const oldCount = m[1] === undefined ? 1 : Number(m[1]);
    const start = Number(m[2]);
    const count = m[3] === undefined ? 1 : Number(m[3]);
    for (let i = 0; i < count; i++) added.add(start + i);
    if (oldCount && !count) removedAt.add(Math.max(1, start));
  }
  return { added: [...added], removedAt: [...removedAt] };
}

async function read(s, p) {
  if (!p || typeof p !== 'string') throw new Error('Choose a file');
  const roots = await rootsOf(s);
  if (!roots.length) throw new Error('This chat’s folder no longer exists');
  const abs = path.isAbsolute(p) ? p : path.join(s.cwd, p);
  const inside = (f) => [...roots, path.resolve(s.cwd)].some((r) => f === r || f.startsWith(r + path.sep));
  const outside = 'The viewer only opens files inside this chat’s folder or repository';
  // Same answer for a missing file outside as for an existing one, so nothing is learned about other folders.
  if (!fs.existsSync(abs)) throw new Error(inside(path.resolve(abs)) ? `Not found: ${p}` : outside);
  const real = realpath(abs);
  if (!inside(real)) throw new Error(outside);
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`${p} is not a file`);
  const fd = fs.openSync(real, 'r');
  const buf = Buffer.alloc(Math.min(st.size, MAX));
  try {
    fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const binary = buf.subarray(0, 8000).includes(0);
  const top = roots[roots.length - 1];
  const rel = path.relative(top, real).split(path.sep).join('/');
  let changes = { added: [], removedAt: [] };
  let status = null;
  const d = await gitx(top, ['--literal-pathspecs', 'diff', '-U0', '--no-color', 'HEAD', '--', rel], 8000);
  if (d.ok && d.out) {
    changes = changedLines(d.out);
    status = 'modified';
  } else {
    const tracked = await gitx(top, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', rel], 4000);
    if (!tracked.ok && (await gitx(top, ['rev-parse', '--show-toplevel'], 4000)).ok) status = 'new';
  }
  const ext = path.extname(real).slice(1).toLowerCase();
  return {
    path: real,
    rel,
    size: st.size,
    truncated: st.size > MAX,
    binary,
    lang: LANG[ext] || (path.basename(real) === 'Makefile' ? 'sh' : 'text'),
    content: binary ? '' : buf.toString('utf8'),
    status,
    changes,
  };
}

module.exports = { read, changedLines };
