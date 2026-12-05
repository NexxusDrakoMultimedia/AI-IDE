// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-uar-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');
const E = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
Object.assign(process.env, E);

const store = require('../lib/store');
const worktree = require('../lib/worktree');
const gitlib = require('../lib/git');

test('Undo merge still works after the worktree has been removed', async () => {
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const r = await fetch(`${base}/api/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const dir = path.join(tmp, 'repo');
    fs.mkdirSync(dir, { recursive: true });
    const g = (...a) => execFileSync('git', a, { cwd: dir, env: process.env }).toString().trim();
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    g('add', '.');
    g('commit', '-qm', 'init');
    const before = g('rev-parse', 'HEAD');

    const s = store.create({ cwd: dir, title: 'wt' });
    s.worktree = await worktree.create(dir, s.number, 'wt');
    s.cwd = s.worktree.path;
    fs.writeFileSync(path.join(s.cwd, 'b.txt'), 'two\n');
    await gitlib.commit(s.worktree.path, 'b', { force: true });

    assert.strictEqual((await post(`sessions/${s.id}/worktree`, { action: 'merge' })).status, 200);
    assert.ok(s.mergeUndo && !s.mergeUndo.undone);
    assert.strictEqual((await post(`sessions/${s.id}/worktree`, { action: 'remove' })).status, 200);
    assert.ok(s.worktree.removed);

    const u = await post(`sessions/${s.id}/worktree`, { action: 'undo-merge' });
    assert.strictEqual(u.status, 200, JSON.stringify(u.body));
    assert.ok(s.mergeUndo.undone);
    assert.strictEqual(g('rev-parse', 'HEAD'), before);
    // A second undo has nothing to do.
    assert.strictEqual((await post(`sessions/${s.id}/worktree`, { action: 'undo-merge' })).status, 400);
    // Other actions still need a live worktree.
    assert.strictEqual((await post(`sessions/${s.id}/worktree`, { action: 'merge' })).status, 400);
  } finally {
    server.close();
  }
});
