// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Unattended runs stay unattended after a hold or a queue, a refused turn counts as stopped,
// pinned repository playbooks, and an unreadable state.json that cannot be moved aside.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-revfix-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_USAGE = '1';

const store = require('../lib/store');
const runner = require('../lib/runner');
const setup = require('../lib/setup');
const followups = require('../lib/followups');
const playbooks = require('../lib/playbooks');
const batch = require('../lib/batch');

const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};
const mkdir = (n) => {
  const d = path.join(tmp, n);
  fs.mkdirSync(d);
  return d; // not a git repository, so no snapshot can be taken
};

test('a message held for worktree setup keeps its auto tag and unattended flag', () => {
  const sent = [];
  setup.init({ send: (id, text, o) => sent.push({ id, text, o }), changed: () => {} });
  const s = store.create({ cwd: tmp });
  s.worktree = { cwd: tmp };
  s.setup = { state: 'failed' };
  assert.ok(setup.hold(s, 'first step', [], true, 'batch'));
  setup.act(s, 'skip');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].o.auto, 'batch');
  assert.strictEqual(sent[0].o.unattended, true);
});

test('an unattended batch turn held by setup, with no snapshot, is refused', async () => {
  const s = store.create({ cwd: mkdir('held') });
  s.worktree = { cwd: s.cwd };
  s.setup = { state: 'running' };
  setup.init({ send: (id, text, o) => runner.send(id, text, o), changed: () => {} });
  runner.send(s.id, 'task', { unattended: true, auto: 'batch' });
  assert.strictEqual(s.setupQueue.length, 1);
  s.setup.state = 'failed';
  setup.act(s, 'skip');
  await until(() => s.status !== 'working');
  const u = s.transcript.find((t) => t.kind === 'user');
  assert.strictEqual(u.auto, 'batch');
  assert.ok(u.blocked, 'the no-snapshot gate applied');
});

test('a refused turn is a stopped turn: the queue pauses and a batch member fails', async () => {
  const seen = [];
  runner.onTurnEnd((s, info) => {
    seen.push(info);
    return followups.turnEnded(s, info);
  });
  const sends = [];
  followups.init({ send: (id, text, o) => sends.push({ text, o }) });
  const s = store.create({ cwd: mkdir('refused') });
  s.batch = { group: 'g', index: 0, state: 'started', text: 'x', concurrency: 1, total: 1 };
  followups.add(s, 'second step', 'turn', { nudge: false });
  runner.send(s.id, 'go', { unattended: true });
  await until(() => seen.length);
  assert.ok(seen[0].blocked && seen[0].stopped);
  assert.strictEqual(s.followupsPaused, 'The turn was stopped');
  assert.strictEqual(sends.length, 0, 'the next step was not sent');
  batch.turnEnded(s, seen[0]);
  assert.strictEqual(s.batch.state, 'failed');
  assert.ok(!s.transcript.find((t) => t.kind === 'user').done);
});

test('a chat you queued into runs without a snapshot; only unattended turns need one', async () => {
  for (const opts of [{ auto: 'batch' }, { auto: 'queued' }]) {
    const s = store.create({ cwd: mkdir(`auto-${opts.auto}`) });
    runner.send(s.id, 'plain hello', opts);
    await until(() => s.status !== 'working');
    assert.ok(s.transcript.some((t) => t.kind === 'assistant'));
  }
});

test('later steps of an unattended playbook are sent unattended', async () => {
  const sends = [];
  followups.init({ send: (id, text, o) => sends.push({ text, o }) });
  const s = store.create({ cwd: tmp });
  s.status = 'ready';
  const book = { name: 'b' };
  playbooks.add(s, book, [{ kind: 'message', when: 'turn', text: 'step two' }], { nudge: false, unattended: true });
  assert.strictEqual(followups.list(s)[0].unattended, true);
  await followups.maybeSend(s, 'turn');
  assert.strictEqual(sends[0].text, 'step two');
  assert.strictEqual(sends[0].o.unattended, true);
  playbooks.add(s, book, [{ kind: 'message', when: 'turn', text: 'step three' }], { nudge: false });
  await followups.maybeSend(s, 'turn');
  assert.strictEqual(sends[1].o.unattended, false);
});

test('a repository playbook is pinned with its steps and runs from the copy', async () => {
  const repo = { id: 'repo:fix.json', name: 'Fix', steps: [{ kind: 'message', when: 'turn', text: 'approved {task}' }] };
  const pin = playbooks.pin(repo);
  assert.deepStrictEqual(pin.steps, [{ kind: 'message', when: 'turn', text: 'approved {task}' }]);
  const book = await playbooks.fromRef(pin, '/does/not/matter');
  assert.strictEqual(book.steps[0].text, 'approved {task}');
  assert.deepStrictEqual(playbooks.pin({ id: 'abc', name: 'Mine', steps: repo.steps }), { id: 'abc', name: 'Mine' });
  const schedule = require('../lib/schedule');
  const sc = schedule.validate({ every: 'daily', time: '09:00', text: 'go', playbook: pin });
  assert.strictEqual(sc.playbook.steps.length, 1);
});

test('state.json that cannot be moved aside is copied, and never overwritten when even that fails', () => {
  const dir = process.env.IDE_DATA_DIR;
  const reset = () => {
    fs.rmSync(path.join(dir, 'backups'), { recursive: true, force: true });
    for (const n of fs.readdirSync(dir)) if (n.startsWith('state')) fs.rmSync(path.join(dir, n));
    store._reset({ backupEveryMs: 0 });
  };
  const realRename = fs.renameSync;
  const realCopy = fs.copyFileSync;
  try {
    reset();
    fs.writeFileSync(store.FILE, '{ not json');
    fs.renameSync = (a, b) => {
      if (a === store.FILE) throw new Error('locked');
      return realRename(a, b);
    };
    store.load();
    assert.ok(store.backups().notice.message.includes('It was kept as state.corrupt-'));
    assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('state.corrupt-')), 'a copy of the bytes exists');

    reset();
    fs.writeFileSync(store.FILE, '{ not json');
    fs.copyFileSync = () => {
      throw new Error('denied');
    };
    store.load();
    store.save(true);
    assert.strictEqual(fs.readFileSync(store.FILE, 'utf8'), '{ not json', 'the unreadable bytes were left alone');
    assert.match(store.backups().notice.message, /could not be kept aside/);
  } finally {
    fs.renameSync = realRename;
    fs.copyFileSync = realCopy;
    store._reset({ backupEveryMs: 0 });
  }
});
