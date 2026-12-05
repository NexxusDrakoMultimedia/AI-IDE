// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-protaudit-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';

const store = require('../lib/store');
const runner = require('../lib/runner');
const config = require('../lib/config');
const alerts = require('../lib/alerts');
const snapshot = require('../lib/snapshot');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};
function repo() {
  const d = fs.mkdtempSync(path.join(tmp, 'r-'));
  git(d, 'init', '-q');
  git(d, 'config', 'user.email', 'a@b.c');
  git(d, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'original\n');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  git(d, 'add', '.');
  git(d, 'commit', '-qm', 'init');
  return d;
}

test('touched() picks out protected paths, including renames', () => {
  const protect = require('../lib/protect');
  const d = repo();
  config.update({ protectPaths: 'CLAUDE.md, .github/workflows/**' });
  const files = [{ path: 'a.txt', status: 'modified' }, { path: 'CLAUDE.md', status: 'modified' }, { path: 'x.md', oldPath: '.github/workflows/ci.yml', status: 'renamed' }];
  assert.deepStrictEqual(protect.touched(d, files).map((f) => f.path), ['CLAUDE.md', 'x.md']);
});

test('a protected file changed outside Edit is flagged, restored with undo, and other work is kept', async () => {
  const d = repo();
  config.update({ protectPaths: 'CLAUDE.md' });
  const s = store.create({ cwd: d });
  // The fake "edit:" writes a file (as Write would); the audit looks at the files, not the tool.
  runner.send(s.id, 'edit:CLAUDE.md=sneaky');
  await until(() => s.status !== 'working' && s.transcript.some((t) => t.kind === 'protected'));
  const w = s.transcript.find((t) => t.kind === 'protected');
  assert.deepStrictEqual(w.files.map((f) => f.path), ['CLAUDE.md']);
  assert.strictEqual(w.state, 'flagged');

  // Other work done after the turn must survive the restore.
  fs.writeFileSync(path.join(d, 'a.txt'), 'mine\n');
  const r = await runner.restoreProtected(s.id, w.id);
  assert.strictEqual(r.state, 'restored');
  assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'original\n');
  assert.strictEqual(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'mine\n');
  assert.ok(w.snapshot && w.snapshot.commit, 'a fresh snapshot was taken first');

  await runner.restoreProtected(s.id, w.id, { undo: true });
  assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'sneaky\n');
  assert.strictEqual(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'mine\n');
});

test('no warning when only unprotected files change, and unattended turns raise an alert', async () => {
  const d = repo();
  config.update({ protectPaths: 'CLAUDE.md' });
  const s = store.create({ cwd: d });
  runner.send(s.id, 'edit:b.txt=hi');
  await until(() => s.status !== 'working');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!s.transcript.some((t) => t.kind === 'protected'));

  const u = store.create({ cwd: d });
  runner.send(u.id, 'edit:CLAUDE.md=bad', { unattended: true });
  await until(() => u.transcript.some((t) => t.kind === 'protected'));
  const a = alerts.pendingFor(u).find((x) => x.kind === 'protected');
  assert.ok(a && a.problem);
});

test('restorePaths removes added files and renames back', async () => {
  const d = repo();
  const snap = await snapshot.take(d, 't');
  fs.writeFileSync(path.join(d, 'new.md'), 'n\n');
  fs.renameSync(path.join(d, 'CLAUDE.md'), path.join(d, 'moved.md'));
  const { files } = await snapshot.changes(snap);
  await snapshot.restorePaths(snap, files);
  assert.ok(!fs.existsSync(path.join(d, 'new.md')));
  assert.ok(!fs.existsSync(path.join(d, 'moved.md')));
  assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'original\n');
});
