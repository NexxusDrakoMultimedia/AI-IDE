// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-audit-'));
process.env.IDE_DATA_DIR = DIR;
process.env.NO_SEED = '1';
process.env.IDE_PASSWORD = 'correct horse battery';
const { server } = require('../server');
const audit = require('../lib/audit');
const auth = require('../lib/auth');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => new Promise((r) => server.close(r)));
const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const file = () => path.join(DIR, 'audit.jsonl');

test('records chain together and verify', () => {
  audit.record('a', { detail: { n: 1 } });
  audit.record('b', { detail: { n: 2 } });
  const lines = fs.readFileSync(file(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(lines[0].prev, audit.GENESIS);
  assert.strictEqual(lines[1].prev, lines[0].hash);
  assert.strictEqual(audit.verify().ok, true);
});

test('secrets and tokens are not stored', () => {
  audit.record('x', { detail: { token: 'abc123', password: 'hunter2', note: 'key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA' } });
  const raw = fs.readFileSync(file(), 'utf8');
  assert.ok(!raw.includes('hunter2') && !raw.includes('abc123') && !raw.includes('AAAAAAAAAAAAAAAA'));
});

test('editing, removing or reordering a record is found', () => {
  const orig = fs.readFileSync(file(), 'utf8');
  const lines = orig.trim().split('\n');
  const check = (text) => {
    fs.writeFileSync(file(), text);
    return audit.verify();
  };
  const edited = lines.slice();
  edited[1] = edited[1].replace('"b"', '"c"');
  let v = check(edited.join('\n') + '\n');
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.broken.line, 2);
  v = check([lines[0], ...lines.slice(2)].join('\n') + '\n');
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.broken.line, 2);
  v = check([lines[1], lines[0], ...lines.slice(2)].join('\n') + '\n');
  assert.strictEqual(v.ok, false);
  assert.strictEqual(v.broken.line, 1);
  v = check('not json\n');
  assert.strictEqual(v.ok, false);
  assert.strictEqual(check(orig).ok, true);
});

test('rotation keeps the chain verifiable and tampering in an old file is found', () => {
  audit._setMax(600);
  for (let i = 0; i < 12; i++) audit.record('fill', { detail: { i } });
  audit._setMax(1024 * 1024);
  assert.ok(fs.readdirSync(DIR).some((f) => /^audit\.\d+\.jsonl$/.test(f)));
  const v = audit.verify();
  assert.strictEqual(v.ok, true);
  assert.ok(v.files > 1);
  const first = path.join(DIR, 'audit.1.jsonl');
  const keep = fs.readFileSync(first, 'utf8');
  fs.writeFileSync(first, keep.replace('"actor":"user"', '"actor":"usr2"'));
  const bad = audit.verify();
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.broken.file, 'audit.1.jsonl');
  fs.writeFileSync(first, keep);
  assert.strictEqual(audit.verify().ok, true);
});

test('a restart carries on from the last hash', () => {
  audit._reset();
  audit.record('after-restart');
  assert.strictEqual(audit.verify().ok, true);
});

test('the routes need a login; logins, devices and revoking are recorded', async () => {
  assert.strictEqual((await fetch(base + '/api/audit')).status, 401);
  assert.strictEqual((await fetch(base + '/api/devices')).status, 401);
  assert.strictEqual((await post('/api/login', { password: 'wrong' })).status, 401);
  const ok = await post('/api/login', { password: 'correct horse battery' }, { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0' });
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  const h = { Cookie: cookie };
  const devs = await (await fetch(base + '/api/devices', { headers: h })).json();
  assert.strictEqual(devs.devices.length, 1);
  assert.strictEqual(devs.devices[0].current, true);
  assert.match(devs.devices[0].label, /Firefox on Linux/);
  assert.ok(!JSON.stringify(devs).includes(cookie.split('=')[1]));
  assert.ok(!fs.readFileSync(path.join(DIR, 'logins.json'), 'utf8').includes(cookie.split('=')[1]));
  const ev = (await (await fetch(base + '/api/audit', { headers: h })).json()).events.map((e) => e.type);
  assert.ok(ev.includes('login') && ev.includes('login-failed'));
  assert.strictEqual((await (await fetch(base + '/api/audit/verify', { headers: h })).json()).ok, true);

  // A second device can be revoked on its own.
  const two = await post('/api/login', { password: 'correct horse battery' }, { 'User-Agent': 'Chrome/1 Android' });
  const c2 = two.headers.get('set-cookie').split(';')[0];
  const list = (await (await fetch(base + '/api/devices', { headers: h })).json()).devices;
  assert.strictEqual(list.length, 2);
  const other = list.find((d) => !d.current);
  const r = await post('/api/devices', { action: 'revoke', id: other.id }, h);
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await fetch(base + '/api/state', { headers: { Cookie: c2 } })).status, 401);
  assert.strictEqual((await fetch(base + '/api/state', { headers: h })).status, 200);
  assert.strictEqual((await post('/api/devices', { action: 'revoke', id: other.id }, h)).status, 404);
  assert.ok((await (await fetch(base + '/api/audit', { headers: h })).json()).events.some((e) => e.type === 'device-revoked'));
});

test('settings changes record names, never values', async () => {
  const c = (await post('/api/login', { password: 'correct horse battery' })).headers.get('set-cookie').split(';')[0];
  const r = await post('/api/settings', { alertUrl: 'https://example.invalid/topic-secret-xyz' }, { Cookie: c });
  assert.strictEqual(r.status, 200);
  const raw = fs.readFileSync(file(), 'utf8');
  assert.ok(raw.includes('settings-changed') && raw.includes('alertUrl'));
  assert.ok(!raw.includes('topic-secret-xyz'));
});

test('a login from a new address raises an alert; the first does not', () => {
  const alerts = require('../lib/alerts');
  const seen = [];
  const orig = alerts.notify;
  alerts.notify = (a) => (seen.push(a), true);
  try {
    fs.rmSync(path.join(DIR, 'login-addresses.json'), { force: true });
    assert.strictEqual(auth.noteAddress('10.0.0.1', 'Firefox'), false);
    assert.strictEqual(auth.noteAddress('10.0.0.1', 'Firefox'), false);
    assert.strictEqual(auth.noteAddress('10.0.0.2', 'Chrome'), true);
    assert.strictEqual(seen.length, 1);
    assert.match(seen[0].text, /10\.0\.0\.2/);
  } finally {
    alerts.notify = orig;
  }
});

test('failed logins are coalesced per address and capped overall, so they cannot flood the log', () => {
  audit._resetLimits();
  const count = () => audit.recent(500).filter((r) => r.type === 'flood-test').length;
  const before = count();
  for (let i = 0; i < 100; i++) audit.recordLimited('flood-test', '10.0.0.1', { actor: 'anonymous', ip: '10.0.0.1' });
  assert.strictEqual(count() - before, 1, 'one record per address per window');
  // Other addresses get their own record, up to the overall cap.
  for (let i = 0; i < 100; i++) audit.recordLimited('flood-test', `10.1.0.${i}`, { actor: 'anonymous' });
  assert.ok(count() - before <= 30, `capped at 30, got ${count() - before}`);
  assert.strictEqual(audit.verify().ok, true);
  audit._resetLimits();
});
