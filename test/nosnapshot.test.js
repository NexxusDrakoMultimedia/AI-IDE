// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-nosnap-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_USAGE = '1';

const store = require('../lib/store');
const runner = require('../lib/runner');
const config = require('../lib/config');
const alerts = require('../lib/alerts');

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

test('unattended turns are blocked, with an alert, when no snapshot was taken', async () => {
  for (const opts of [{ unattended: true }, { unattended: true, auto: 'batch' }, { unattended: true, auto: 'queued' }]) {
    const s = store.create({ cwd: mkdir(`blocked-${Object.values(opts).join('-')}-${Math.random().toString(36).slice(2)}`) });
    runner.send(s.id, 'do it', opts);
    await until(() => s.status !== 'working');
    assert.ok(!s.transcript.some((t) => t.kind === 'assistant'), 'Claude never ran');
    const w = s.transcript.find((t) => t.kind === 'warning' && t.blocked);
    assert.ok(w, 'a blocked warning is shown');
    assert.match(w.sub, /not a git repository/);
    const a = alerts.pendingFor(s).find((x) => x.kind === 'blocked');
    assert.ok(a && a.problem, 'raises a problem alert');
  }
});

test('interactive turns still run without a snapshot', async () => {
  const s = store.create({ cwd: mkdir('interactive') });
  runner.send(s.id, 'plain hello');
  await until(() => s.status !== 'working');
  assert.ok(s.transcript.some((t) => t.kind === 'assistant'));
  assert.ok(!s.transcript.some((t) => t.blocked));
});

test('the setting can allow unattended turns without a snapshot', async () => {
  config.update({ unattendedNoSnapshot: 'allow' });
  try {
    const s = store.create({ cwd: mkdir('allowed') });
    runner.send(s.id, 'plain go', { unattended: true });
    await until(() => s.status !== 'working');
    assert.ok(s.transcript.some((t) => t.kind === 'assistant'));
  } finally {
    config.update({ unattendedNoSnapshot: null });
  }
});

test('with snapshots off, an unattended turn is refused too', async () => {
  config.update({ snapshots: false });
  try {
    const s = store.create({ cwd: mkdir('snapsoff') });
    runner.send(s.id, 'go', { unattended: true });
    await until(() => s.status !== 'working');
    const w = s.transcript.find((t) => t.kind === 'warning' && t.blocked);
    assert.match(w.sub, /snapshots are turned off/);
  } finally {
    config.update({ snapshots: null });
  }
});
