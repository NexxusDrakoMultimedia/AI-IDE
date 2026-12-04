'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.IDE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-auth-'));
process.env.NO_SEED = '1';
process.env.IDE_PASSWORD = 'correct horse battery';
const { server } = require('../server');
const auth = require('../lib/auth');

let base;
test.before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
test.after(() => new Promise((r) => server.close(r)));
const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('password hashes verify and differ per salt', () => {
  const a = auth.hash('pw123456');
  assert.ok(auth.check('pw123456', a));
  assert.ok(!auth.check('pw123457', a));
  assert.notStrictEqual(a, auth.hash('pw123456'));
});

test('logged-out browsers get the login page; the API says 401', async () => {
  const page = await fetch(base + '/', { redirect: 'manual' });
  assert.strictEqual(page.status, 302);
  assert.match(page.headers.get('location'), /^\/login\.html\?next=/);
  assert.strictEqual((await fetch(base + '/login.html')).status, 200);
  assert.strictEqual((await fetch(base + '/api/state')).status, 401);
  assert.strictEqual((await fetch(base + '/api/uploads/x.png')).status, 401);
});

test('logging in sets a cookie that opens everything, from any host name', async () => {
  assert.strictEqual((await post('/api/login', { password: 'nope' })).status, 401);
  const ok = await post('/api/login', { password: 'correct horse battery' });
  assert.strictEqual(ok.status, 200);
  const cookie = ok.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const c = cookie.split(';')[0];
  assert.strictEqual((await fetch(base + '/api/state', { headers: { cookie: c } })).status, 200);
  // A LAN address is fine once logged in (DNS rebinding cannot carry the cookie).
  const http = require('http');
  const status = await new Promise((r) => http.get(base + '/api/state', { headers: { cookie: c, Host: '192.168.1.20:4317' } }, (res) => { res.resume(); r(res.statusCode); }));
  assert.strictEqual(status, 200);
  // Settings never reveal the password.
  const st = await (await fetch(base + '/api/settings', { headers: { cookie: c } })).json();
  const pw = st.settings.find((s) => s.key === 'passwordHash');
  assert.strictEqual(pw.value, '');
  assert.strictEqual(pw.isSet, true);
  await post('/api/logout', {}, { cookie: c });
  assert.strictEqual((await fetch(base + '/api/state', { headers: { cookie: c } })).status, 401);
});

test('guesses from one address run one at a time, and a correct password still works', async () => {
  const all = await Promise.all([1, 2, 3].map((i) => post('/api/login', { password: `guess${i}` })));
  const codes = all.map((r) => r.status).sort();
  assert.deepStrictEqual(codes, [401, 429, 429]);
  // Failures slow the next answer but never lock the owner out.
  for (let i = 0; i < 3; i++) await post('/api/login', { password: `again${i}` });
  assert.ok(auth.delayFor('::ffff:127.0.0.1') >= 1200 || auth.delayFor('127.0.0.1') >= 1200);
  const ok = await post('/api/login', { password: 'correct horse battery' });
  assert.strictEqual(ok.status, 200);
});

test('a malformed login cookie is refused without crashing the server', async () => {
  const r = await fetch(base + '/', { redirect: 'manual', headers: { cookie: 'ide_auth=%' } });
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await fetch(base + '/api/auth', { headers: { cookie: 'ide_auth=%E0%A4%A' } })).status, 200);
});

test('logging out closes that browser\'s event stream', async () => {
  const c = (await post('/api/login', { password: 'correct horse battery' })).headers.get('set-cookie').split(';')[0];
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/events', { headers: { cookie: c }, signal: ctrl.signal });
  assert.strictEqual(res.status, 200);
  const reader = res.body.getReader();
  await reader.read(); // retry line
  await post('/api/logout', {}, { cookie: c });
  const deadline = Date.now() + 3000;
  let done = false;
  while (!done && Date.now() < deadline) done = (await reader.read()).done;
  assert.ok(done, 'stream ended');
  ctrl.abort();
});
