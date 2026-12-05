// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-orph-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');

const store = require('../lib/store');
const worktree = require('../lib/worktree');
const orphans = require('../lib/orphans');
const doctor = require('../lib/doctor');

// Git reports paths in its own form on Windows (short names, slashes, case), so compare real paths.
const real = (p) => { try { p = fs.realpathSync.native(path.resolve(p)); } catch {} return process.platform === 'win32' ? p.toLowerCase() : p; };
const sameDir = (a, b) => !!a && !!b && real(a) === real(b);

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, env }).toString().trim();
function repo(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  g(dir, 'init', '-q', '-b', 'main');
  g(dir, 'config', 'user.email', 't@t');
  g(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  g(dir, 'add', '.');
  g(dir, 'commit', '-qm', 'init');
  return dir;
}
// A chat in `dir` with its own worktree, then forget the chat (as a restored backup would).
async function leftover(dir, title) {
  const s = store.create({ title, cwd: dir });
  s.worktree = await worktree.create(dir, s.number, title);
  s.cwd = s.worktree.cwd;
  return s;
}

test('owned worktrees are not listed; a forgotten one is, with its state', async () => {
  const dir = repo('r1');
  const keep = store.create({ title: 'anchor', cwd: dir });
  const own = await leftover(dir, 'owned');
  const gone = await leftover(dir, 'gone');
  fs.writeFileSync(path.join(gone.worktree.path, 'b.txt'), 'x\n');
  g(gone.worktree.path, 'add', '.');
  g(gone.worktree.path, 'commit', '-qm', 'work');
  fs.writeFileSync(path.join(gone.worktree.path, 'wip.txt'), 'y\n');
  store.remove(gone.id);
  const items = await orphans.list();
  const mine = items.filter((i) => sameDir(i.repo, dir));
  assert.strictEqual(mine.length, 1);
  const it = mine[0];
  assert.strictEqual(it.kind, 'worktree');
  assert.strictEqual(it.branch, gone.worktree.branch);
  assert.strictEqual(it.ahead, 1);
  assert.strictEqual(it.behind, 0);
  assert.strictEqual(it.dirty, 1);
  assert.strictEqual(it.lastCommit.subject, 'work');
  assert.ok(it.size.bytes > 0);
  assert.ok(!items.some((i) => i.path === own.worktree.path));
  const sum = await orphans.summary();
  assert.ok(sum.count >= 1 && sum.dirty >= 1);
  assert.ok((await orphans.list({ size: false })).every((i) => i.size == null), 'the setup check does not walk folders for sizes');
  assert.ok(!/await loadOrphans\(\);\n\s+await loadSecurity/.test(fs.readFileSync(path.join(__dirname, '..', 'public', 'settings.js'), 'utf8')), 'Settings does not wait for the orphan scan on open');
  const row = (await doctor.check({ orphans: sum })).rows.find((r) => r.id === 'orphans');
  assert.ok(row && row.warn && !row.ok);
  const chk = await doctor.check({ orphans: sum });
  assert.strictEqual(chk.warn, true);
  void keep;
});

test('delete refuses dirty or unmerged work and loses nothing', async () => {
  const dir = repo('r2');
  store.create({ title: 'anchor', cwd: dir });
  const s = await leftover(dir, 'unmerged');
  fs.writeFileSync(path.join(s.worktree.path, 'c.txt'), 'c\n');
  g(s.worktree.path, 'add', '.');
  g(s.worktree.path, 'commit', '-qm', 'c');
  store.remove(s.id);
  const [it] = (await orphans.list()).filter((i) => sameDir(i.repo, dir));
  await assert.rejects(orphans.remove(it.id), /does not have|uncommitted/);
  assert.ok(fs.existsSync(s.worktree.path));
  assert.ok(g(dir, 'branch', '--list', s.worktree.branch));
  await assert.rejects(orphans.remove('nonsense'), /no longer there/);
});

test('delete removes a clean, merged worktree and a merged branch', async () => {
  const dir = repo('r3');
  store.create({ title: 'anchor', cwd: dir });
  const s = await leftover(dir, 'merged');
  store.remove(s.id);
  g(dir, 'branch', 'ide/9999-spare');
  const items = (await orphans.list()).filter((i) => sameDir(i.repo, dir));
  assert.strictEqual(items.length, 2);
  for (const i of items) assert.ok(i.merged);
  for (const i of items) await orphans.remove(i.id);
  assert.ok(!fs.existsSync(s.worktree.path));
  assert.strictEqual(g(dir, 'branch', '--list', 'ide/*'), '');
  assert.strictEqual((await orphans.list()).filter((i) => sameDir(i.repo, dir)).length, 0);
});

test('archive keeps commits and uncommitted files under refs, then removes', async () => {
  const dir = repo('r4');
  store.create({ title: 'anchor', cwd: dir });
  const s = await leftover(dir, 'arch');
  fs.writeFileSync(path.join(s.worktree.path, 'd.txt'), 'd\n');
  g(s.worktree.path, 'add', '.');
  g(s.worktree.path, 'commit', '-qm', 'd');
  const tip = g(s.worktree.path, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(s.worktree.path, 'wip.txt'), 'wip\n');
  store.remove(s.id);
  const [it] = (await orphans.list()).filter((i) => sameDir(i.repo, dir));
  const r = await orphans.archive(it.id);
  assert.strictEqual(r.refs.length, 2);
  assert.ok(!fs.existsSync(s.worktree.path));
  assert.strictEqual(g(dir, 'branch', '--list', 'ide/*'), '');
  const refs = g(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/ide/archive/');
  assert.ok(refs.includes(tip));
  const snap = r.refs.find((x) => x.endsWith('-uncommitted'));
  assert.strictEqual(g(dir, 'show', `${snap}:wip.txt`), 'wip');
});

test('adopt makes a chat attached to a worktree, and to a branch with no checkout', async () => {
  const dir = repo('r5');
  store.create({ title: 'anchor', cwd: dir });
  const s = await leftover(dir, 'adoptme');
  store.remove(s.id);
  let [it] = (await orphans.list()).filter((i) => sameDir(i.repo, dir));
  const r = await orphans.adopt(it.id);
  assert.ok(sameDir(r.session.worktree.path, s.worktree.path), 'the adopted chat points at the same folder');
  assert.strictEqual(r.session.worktree.branch, s.worktree.branch);
  assert.strictEqual((await orphans.list()).filter((i) => sameDir(i.repo, dir)).length, 0);
  // Branch only.
  g(dir, 'branch', 'ide/0042-lonely');
  [it] = (await orphans.list()).filter((i) => sameDir(i.repo, dir));
  assert.strictEqual(it.kind, 'branch');
  const r2 = await orphans.adopt(it.id);
  assert.ok(fs.existsSync(r2.session.worktree.path));
  assert.strictEqual(g(r2.session.worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'ide/0042-lonely');
  assert.strictEqual((await orphans.list()).filter((i) => sameDir(i.repo, dir)).length, 0);
});
