// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-rpb-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const store = require('../lib/store');
const repoconf = require('../lib/repoconf');
const playbooks = require('../lib/playbooks');
const followups = require('../lib/followups');
const schedule = require('../lib/schedule');
const issues = require('../lib/issues');
const { server } = require('../server');

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
};
function makeRepo(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, '.ai-ide', 'playbooks'), { recursive: true });
  const pbs = path.join(dir, '.ai-ide', 'playbooks');
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\n');
  fs.writeFileSync(path.join(pbs, 'good.json'), JSON.stringify({ name: 'Plain repo book', steps: [{ kind: 'message', text: 'plain {task}' }, { kind: 'pr', when: 'you' }] }));
  fs.writeFileSync(path.join(pbs, 'bad.json'), '{ not json');
  fs.writeFileSync(path.join(pbs, 'empty.json'), JSON.stringify({ name: 'x', steps: [] }));
  fs.writeFileSync(path.join(pbs, 'huge.json'), JSON.stringify({ name: 'x', steps: [{ kind: 'message', text: 'a'.repeat(70_000) }] }));
  fs.writeFileSync(path.join(pbs, 'many.json'), JSON.stringify({ name: 'x', steps: Array.from({ length: 13 }, () => ({ kind: 'message', text: 'a' })) }));
  fs.writeFileSync(path.join(pbs, 'notes.txt'), 'ignored');
  const g = (...a) => execFileSync('git', a, { cwd: dir }).toString();
  g('init', '-q', '-b', 'main');
  g('add', '.');
  g('commit', '-qm', 'init');
  return dir;
}

test('repository playbooks are validated, capped and never run on load', async () => {
  const dir = makeRepo('r1');
  const r = repoconf.loadPlaybooks(dir);
  assert.deepStrictEqual(r.books.map((b) => b.id), ['repo:good']);
  assert.strictEqual(r.books[0].repo, true);
  assert.strictEqual(r.problems.length, 4);
  assert.deepStrictEqual(repoconf.loadPlaybooks(path.join(tmp, 'nowhere')), { books: [], problems: [] });
  const merged = await playbooks.forCwd(dir);
  assert.ok(merged.playbooks.some((b) => b.builtIn));
  assert.ok(merged.playbooks.some((b) => b.id === 'repo:good'));
  assert.strictEqual((await playbooks.resolve('repo:good', dir)).name, 'Plain repo book');
  await assert.rejects(() => playbooks.resolve('repo:bad', dir), /missing or not valid/);
  await assert.rejects(() => playbooks.resolve('repo:../x', dir), /missing or not valid/);
});

test('schedules and issue text accept a playbook', () => {
  assert.throws(() => schedule.validate({ every: 'daily', time: '09:00', text: '' }), /Write the message/);
  const v = schedule.validate({ every: 'daily', time: '09:00', text: '', playbook: { id: 'repo:good' } });
  assert.deepStrictEqual(v.playbook, { id: 'repo:good' });
  const i = { number: 7, title: 'T', body: 'B', url: '', labels: [], comments: [] };
  assert.match(issues.message(i), /Understand the issue first/);
  assert.doesNotMatch(issues.message(i, { bare: true }), /Understand the issue first/);
});

test('a due schedule, a batch and an issue-style batch start the playbook', async () => {
  const dir = makeRepo('r2');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const r = await fetch(`${base}/api/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    // Batch: each task becomes the playbook's {task}; the rest of the steps are queued.
    const bad = await post('batch', { tasks: 'one', cwd: dir, playbook: { id: 'repo:nope' } });
    assert.strictEqual(bad.status, 404);
    const b = await post('batch', { tasks: 'first job\nsecond job', cwd: dir, concurrency: 2, playbook: { id: 'repo:good' } });
    assert.strictEqual(b.status, 201, JSON.stringify(b.body));
    for (const [n, id] of b.body.ids.entries()) {
      const c = store.get(id);
      assert.strictEqual(c.batch.playbook.id, 'repo:good');
      await until(() => c.transcript.some((t) => t.kind === 'user' && t.text === `plain ${n ? 'second' : 'first'} job`));
      assert.strictEqual(followups.list(c)[0].kind, 'pr');
    }
    // Schedule: set through the API, then make it due.
    const s = store.create({ cwd: dir, title: 'sched' });
    const bad2 = await post(`sessions/${s.id}/schedule`, { every: 'daily', time: '09:00', text: 'x', playbook: { id: 'repo:nope' } });
    assert.strictEqual(bad2.status, 400);
    const ok = await post(`sessions/${s.id}/schedule`, { every: 'daily', time: '09:00', text: 'nightly', playbook: { id: 'repo:good' } });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
    s.schedule.nextRun = Date.now() - 1000;
    schedule.tick();
    await until(() => s.transcript.some((t) => t.kind === 'user' && t.text === 'plain nightly'));
    assert.strictEqual(followups.list(s)[0].kind, 'pr');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
