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

test('guessing is throttled', async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await post('/api/login', { password: `guess${i}` });
  assert.strictEqual(last.status, 429);
});
