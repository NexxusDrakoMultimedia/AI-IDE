'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.IDE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-srv-'));
process.env.NO_SEED = '1';
const { server } = require('../server');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => new Promise((r) => server.close(r)));

const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('settings can be read and saved', async () => {
  const g = await (await fetch(base + '/api/settings')).json();
  assert.ok(g.settings.find((s) => s.key === 'permissionMode'));
  const r = await post('/api/settings', { staleHours: 9 });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).settings.find((s) => s.key === 'staleHours').value, 9);
  const bad = await post('/api/settings', { staleHours: -1 });
  assert.strictEqual(bad.status, 400);
});

test('cross-site and non-JSON writes are refused', async () => {
  const plain = await fetch(base + '/api/settings', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"permissionMode":"bypassPermissions"}' });
  assert.strictEqual(plain.status, 403);
  const cross = await post('/api/settings', { permissionMode: 'bypassPermissions' }, { Origin: 'https://evil.example' });
  assert.strictEqual(cross.status, 403);
  const same = await post('/api/settings', { staleHours: 7 }, { Origin: base });
  assert.strictEqual(same.status, 200);
  const g = await (await fetch(base + '/api/settings')).json();
  assert.notStrictEqual(g.settings.find((s) => s.key === 'permissionMode').value, 'bypassPermissions');
});

test('requests for a non-local Host are refused (DNS rebinding)', async () => {
  const http = require('http');
  const status = await new Promise((resolve) => {
    const req = http.request(base + '/api/state', { headers: { Host: 'attacker.example:4317' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end();
  });
  assert.strictEqual(status, 403);
});

test('Test CLI reports a missing command', async () => {
  const r = await (await post('/api/settings/test-cli', { bin: 'definitely-not-a-real-cli-xyz' })).json();
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /not found/);
});
