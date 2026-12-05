// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Auto-fix of a chat's pull request: failing runs and new review comments go back to Claude
// once each, up to a cap, only when switched on. Uses the fake gh; no network.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-prfix-'));
process.env.IDE_DATA_DIR = tmp;
process.env.FAKE_GH_LOG = path.join(tmp, 'gh.jsonl');
const WIN = process.platform === 'win32';
if (!WIN) process.env.PATH = `${path.join(__dirname, 'fixtures', 'bin')}${path.delimiter}${process.env.PATH}`;

const store = require('../lib/store');
const config = require('../lib/config');
const prlib = require('../lib/pr');

const opts = { skip: WIN && 'the fake gh is a shebang script' };
function chat() {
  const s = store.create({ cwd: tmp });
  s.pr = { url: 'https://github.com/o/r/pull/1', number: 1, state: 'OPEN' };
  return s;
}
const mk = () => {
  const sent = [];
  return { sent, send: (id, text, o) => (sent.push({ id, text, o }), { ok: true }) };
};

test('auto-fix: off by default, on per chat or globally', opts, async () => {
  process.env.FAKE_GH_FAIL_RUN = '55';
  const s = chat();
  const m = mk();
  await prlib.poll(s);
  assert.strictEqual(prlib.autoFixOn(s), false);
  assert.strictEqual(await prlib.autoFix(s, m), null);
  assert.strictEqual(m.sent.length, 0);
  s.prAutoFix = true;
  assert.ok(await prlib.autoFix(s, m));
  assert.strictEqual(m.sent.length, 1);
  assert.strictEqual(m.sent[0].o.auto, 'pr');
  assert.strictEqual(m.sent[0].o.unattended, true, 'auto-fix turns use the unattended profile');
  assert.ok(m.sent[0].text.includes('<<<untrusted>>>'), 'third-party text is marked as data');
  assert.ok(m.sent[0].text.includes('AssertionError') && m.sent[0].text.includes('Off by one here.'), 'failure log and review comment in one message');
  const g = chat();
  config.update({ prAutoFix: true });
  assert.strictEqual(prlib.autoFixOn(g), true);
  g.prAutoFix = false;
  assert.strictEqual(prlib.autoFixOn(g), false, 'a chat can opt out');
  config.update({ prAutoFix: false });
});

test('auto-fix: the same run and comment are never sent twice; new ones are; the cap holds', opts, async () => {
  process.env.FAKE_GH_FAIL_RUN = '60';
  const s = chat();
  s.prAutoFix = true;
  const m = mk();
  await prlib.poll(s);
  await prlib.autoFix(s, m);
  await prlib.poll(s);
  await prlib.autoFix(s, m);
  await prlib.poll(s);
  await prlib.autoFix(s, m);
  assert.strictEqual(m.sent.length, 1, 'no duplicate sends for the same run and comment');
  process.env.FAKE_GH_FAIL_RUN = '61';
  await prlib.poll(s);
  await prlib.autoFix(s, m);
  assert.strictEqual(m.sent.length, 2, 'a new run is sent');
  assert.ok(!m.sent[1].text.includes('Off by one'), 'an already-sent comment is not repeated');
  config.update({ prAutoFixMax: 2 });
  process.env.FAKE_GH_FAIL_RUN = '62';
  await prlib.poll(s);
  assert.strictEqual(await prlib.autoFix(s, m), null);
  assert.strictEqual(m.sent.length, 2, 'cap reached');
  assert.strictEqual(s.pr.auto.attempts, 2);
  await prlib.autoFix(s, m);
  assert.strictEqual(s.transcript.filter((t) => /attempts? on PR/.test(t.text || '')).length, 1, 'the cap is noted once');
  config.update({ prAutoFixMax: 3 });
});

test('auto-fix: spend limit, stop everything, watchdog and closed chats hold it', opts, async () => {
  process.env.FAKE_GH_FAIL_RUN = '70';
  const m = mk();
  const refuse = () => {
    throw new Error('Today’s estimated spend is over your daily budget');
  };
  const s = chat();
  s.prAutoFix = true;
  await prlib.poll(s);
  assert.strictEqual(await prlib.autoFix(s, { send: refuse }), null);
  await prlib.autoFix(s, { send: refuse });
  assert.strictEqual(s.transcript.filter((t) => /did not send/.test(t.text || '')).length, 1, 'refusal said once');
  assert.strictEqual(s.pr.auto.attempts, 0, 'a refused send is not an attempt');
  assert.ok(await prlib.autoFix(s, m), 'tries again once the limit is lifted');

  const p = chat();
  p.prAutoFix = true;
  await prlib.poll(p);
  p.pr.auto = { paused: 'Stopped by Stop everything' };
  assert.strictEqual(await prlib.autoFix(p, m), null);
  const w = chat();
  w.prAutoFix = true;
  await prlib.poll(w);
  w.transcript.push({ kind: 'watchdog', id: 'x', reason: 'runaway' });
  assert.strictEqual(await prlib.autoFix(w, m), null);
  const c = chat();
  c.prAutoFix = true;
  c.status = 'closed';
  await prlib.poll(c);
  assert.strictEqual(await prlib.autoFix(c, m), null);
  const r = chat();
  r.prAutoFix = true;
  await prlib.poll(r);
  assert.strictEqual(await prlib.autoFix(r, { ...m, isRunning: () => true }), null, 'not while a turn is running');
  assert.strictEqual(m.sent.length, 1);
});
