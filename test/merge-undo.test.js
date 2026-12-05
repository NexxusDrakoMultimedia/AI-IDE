// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-mundo-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');

const worktree = require('../lib/worktree');
const gitlib = require('../lib/git');
const store = require('../lib/store');
const repoconf = require('../lib/repoconf');
const checks = require('../lib/checks');

let n = 0;
function setup() {
  const dir = path.join(tmp, `repo${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'keep\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return { dir, g };
}
async function branchWithCommit(dir, number, file, text) {
  const wt = await worktree.create(dir, number, 'work');
  fs.writeFileSync(path.join(wt.path, file), text);
  await gitlib.commit(wt.path, `Add ${file}`);
  return wt;
}

test('merge records an undo note and undo restores the branch', async () => {
  const { dir, g } = setup();
  const before = g('rev-parse', 'HEAD');
  const wt = await branchWithCommit(dir, 1, 'b.txt', 'b\n');
  const r = await worktree.merge(wt, 'Merge');
  assert.strictEqual(r.undo.preHead, before);
  assert.strictEqual(r.undo.mergeCommit, g('rev-parse', 'HEAD'));
  assert.ok(r.undo.snapshot && r.undo.snapshot.commit);
  assert.ok(g('for-each-ref', 'refs/ide/snapshots').includes(r.undo.snapshot.commit));
  const u = await worktree.undoMerge(r.undo);
  assert.strictEqual(u.mode, 'reset');
  assert.strictEqual(g('rev-parse', 'HEAD'), before);
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')));
  assert.strictEqual(g('rev-parse', `refs/ide/undone/${r.undo.mergeCommit}^2`), g('rev-parse', wt.branch));
  await worktree.remove(wt, { force: true });
});

test('undo keeps uncommitted work in the main checkout, or refuses when it overlaps', async () => {
  const { dir, g } = setup();
  const wt = await branchWithCommit(dir, 2, 'b.txt', 'b\n');
  fs.writeFileSync(path.join(dir, 'keep.txt'), 'my edit\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n');
  const r = await worktree.merge(wt, 'Merge');
  await worktree.undoMerge(r.undo);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'my edit\n');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'untracked\n');
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')));

  // An uncommitted edit to a file the merge changed blocks the undo and loses nothing.
  g('checkout', '-q', '--', 'keep.txt');
  fs.rmSync(path.join(dir, 'new.txt'));
  const r2 = await worktree.merge(wt, 'Merge again');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'edited after merge\n');
  await assert.rejects(worktree.undoMerge(r2.undo), /overlap/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'edited after merge\n');
  assert.strictEqual(g('rev-parse', 'HEAD'), r2.undo.mergeCommit);
  await worktree.remove(wt, { force: true });
});

test('undo refuses when the branch moved on, and force reverts instead', async () => {
  const { dir, g } = setup();
  const wt = await branchWithCommit(dir, 3, 'b.txt', 'b\n');
  const r = await worktree.merge(wt, 'Merge');
  fs.writeFileSync(path.join(dir, 'later.txt'), 'later\n');
  g('add', '.');
  g('commit', '-qm', 'later');
  const tip = g('rev-parse', 'HEAD');
  await assert.rejects(worktree.undoMerge(r.undo), (e) => e.code === 'moved' && /moved on/.test(e.message));
  assert.strictEqual(g('rev-parse', 'HEAD'), tip);
  const u = await worktree.undoMerge(r.undo, { force: true });
  assert.strictEqual(u.mode, 'revert');
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'later.txt')));
  await worktree.remove(wt, { force: true });
});

test('undo refuses on another branch', async () => {
  const { dir, g } = setup();
  const wt = await branchWithCommit(dir, 4, 'b.txt', 'b\n');
  const r = await worktree.merge(wt, 'Merge');
  g('checkout', '-q', '-b', 'other');
  await assert.rejects(worktree.undoMerge(r.undo), /is on other, not main/);
  await assert.rejects(worktree.undoMerge(null), /no merge to undo/);
  await worktree.remove(wt, { force: true });
});

test('pre-flight runs the checks on a temporary merge and leaves the repository alone', async () => {
  const { dir, g } = setup();
  const wt = await branchWithCommit(dir, 5, 'b.txt', 'b\n');
  // The base moves on with a file the check needs only after merging.
  repoconf.update(await repoconf.mainTop(dir), { checks: { command: 'test -f b.txt && test -f c.txt', auto: false } });
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c\n');
  g('add', '.');
  g('commit', '-qm', 'c');
  const s = { id: 'x', worktree: wt, cwd: dir };
  const head = g('rev-parse', 'HEAD');
  const p = await checks.preflight(s);
  assert.strictEqual(p.ok, true, p.log);
  assert.strictEqual(g('rev-parse', 'HEAD'), head);
  assert.strictEqual(g('status', '--porcelain'), '');
  assert.ok(!g('worktree', 'list').includes('ide-preflight'));

  repoconf.update(await repoconf.mainTop(dir), { checks: { command: 'test -f nope.txt', auto: false } });
  const bad = await checks.preflight(s);
  assert.strictEqual(bad.ok, false);
  assert.ok(!bad.conflict);

  repoconf.update(await repoconf.mainTop(dir), { checks: { command: '' } });
  assert.strictEqual((await checks.preflight(s)).skipped, true);
  await worktree.remove(wt, { force: true });
});

test('pre-flight reports conflicts without touching main', async () => {
  const { dir, g } = setup();
  const wt = await branchWithCommit(dir, 6, 'a.txt', 'theirs\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'ours\n');
  g('commit', '-qam', 'ours');
  repoconf.update(await repoconf.mainTop(dir), { checks: { command: 'true', auto: false } });
  const p = await checks.preflight({ id: 'y', worktree: wt, cwd: dir });
  assert.strictEqual(p.conflict, true);
  assert.deepStrictEqual(p.files, ['a.txt']);
  assert.strictEqual(g('status', '--porcelain'), '');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'ours\n');
  await worktree.remove(wt, { force: true });
});
