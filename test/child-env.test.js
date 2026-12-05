// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-childenv-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.IDE_PASSWORD = 'hunter2-secret';
process.env.IDE_SHARE_SECRET = 'share-secret';
process.env.GH_TOKEN = 'gh-token-stays';
process.env.FAKE_ENV_FILE = path.join(tmp, 'env.json');

const platform = require('../lib/platform');
const store = require('../lib/store');
const runner = require('../lib/runner');
const shell = require('../lib/shell');

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};

test('childEnv drops the IDE’s own secrets and keeps what tools need', () => {
  const base = { PATH: '/bin', HOME: '/h', GH_TOKEN: 't', SSH_AUTH_SOCK: '/s', ANTHROPIC_API_KEY: 'k', IDE_PASSWORD: 'p', ide_password: 'p2', IDE_PASSWORD_HASH: 'h', IDE_SHARE_SECRET: 's', IDE_VAPID_PRIVATE_KEY: 'v', IDE_CLI_OVERRIDES: '{}', IDE_DATA_DIR: '/d' };
  const env = platform.childEnv({ CI: '1' }, base);
  for (const k of ['IDE_PASSWORD', 'ide_password', 'IDE_PASSWORD_HASH', 'IDE_SHARE_SECRET', 'IDE_VAPID_PRIVATE_KEY', 'IDE_CLI_OVERRIDES']) assert.ok(!(k in env), `${k} removed`);
  for (const k of ['PATH', 'HOME', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'ANTHROPIC_API_KEY', 'IDE_DATA_DIR', 'CI']) assert.ok(k in env, `${k} kept`);
  assert.ok(!('IDE_PASSWORD' in platform.childEnv()), 'defaults to process.env');
  assert.strictEqual(base.IDE_PASSWORD, 'p', 'the source is not changed');
});

test('a Claude turn does not see IDE_PASSWORD, but still gets PATH, HOME and GH_TOKEN', async () => {
  const cwd = path.join(tmp, 'work');
  fs.mkdirSync(cwd);
  const s = store.create({ cwd });
  runner.send(s.id, 'envdump');
  await until(() => fs.existsSync(process.env.FAKE_ENV_FILE) && s.status !== 'working');
  const env = JSON.parse(fs.readFileSync(process.env.FAKE_ENV_FILE, 'utf8'));
  assert.ok(!('IDE_PASSWORD' in env));
  assert.ok(!('IDE_SHARE_SECRET' in env));
  assert.ok(env.PATH && (env.HOME || env.USERPROFILE));
  assert.strictEqual(env.GH_TOKEN, 'gh-token-stays');
});

test('a command run in a chat’s shell does not see IDE_PASSWORD', async () => {
  if (!platform.bash()) return;
  const { promise } = shell.run('node -e "process.stdout.write(JSON.stringify([process.env.IDE_PASSWORD||null,process.env.IDE_SHARE_SECRET||null,!!process.env.PATH]))"', tmp);
  const r = await promise;
  assert.deepStrictEqual(JSON.parse(r.out.trim().split('\n').pop()), [null, null, true]);
});

test('execFileBin and spawnBin default to the scrubbed environment', async () => {
  const code = 'process.stdout.write(String(process.env.IDE_PASSWORD) + (process.env.PATH ? " path" : ""))';
  const out = await new Promise((resolve) => platform.execFileBin(process.execPath, ['-e', code], {}, (e, so) => resolve(String(so))));
  assert.strictEqual(out, 'undefined path');
});
