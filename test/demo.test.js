// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
// Demo data appears only when demo mode is chosen, and goes when it is turned off.
// Each case runs the store in its own Node process, because the store keeps its state in memory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const STORE = path.join(__dirname, '..', 'lib', 'store.js');

// Loads the store in a fresh process and prints what it holds; `then` runs after loading.
function run(dataDir, env = {}, then = '') {
  const script = `const store = require(${JSON.stringify(STORE)}); const st = store.load(); ${then}
    process.stdout.write(JSON.stringify({ n: st.sessions.length, demo: st.sessions.filter((s) => s.demo).length,
      titles: st.sessions.map((s) => s.title), repos: st.repos || null, openTabs: st.openTabs || [], activeTab: st.activeTab || null }));`;
  const clean = { ...process.env };
  for (const k of ['NO_SEED', 'DEMO', 'IDE_CLI_OVERRIDES']) delete clean[k];
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { env: { ...clean, IDE_DATA_DIR: dataDir, ...env }, encoding: 'utf8' }));
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ide-demo-'));
const DEMO = { IDE_CLI_OVERRIDES: JSON.stringify({ demo: true }) };

test('a first run without demo mode starts with no chats and no repositories', () => {
  const r = run(tmp());
  assert.strictEqual(r.n, 0);
  assert.strictEqual(r.repos, null);
});

test('a first run in demo mode seeds the sample chats and repositories', () => {
  const r = run(tmp(), DEMO);
  assert.ok(r.demo > 5, `expected sample chats, got ${r.demo}`);
  assert.strictEqual(r.demo, r.n);
  assert.ok(Array.isArray(r.repos) && r.repos.length > 0);
});

test('NO_SEED keeps demo mode empty', () => {
  assert.strictEqual(run(tmp(), { ...DEMO, NO_SEED: '1' }).n, 0);
});

test('turning demo mode off removes the samples and their tabs but keeps your chats', () => {
  const dir = tmp();
  run(dir, DEMO, `store.create({ title: 'Mine', cwd: process.cwd() }); store.save(true);`);
  const r = run(dir);
  assert.deepStrictEqual(r.titles, ['Mine']);
  assert.strictEqual(r.repos, null);
  assert.deepStrictEqual(r.openTabs, []);
  assert.strictEqual(r.activeTab, null);
  // And it stays that way: the samples do not come back while demo mode is off.
  assert.deepStrictEqual(run(dir).titles, ['Mine']);
});

test('demo mode only seeds an empty list', () => {
  const dir = tmp();
  run(dir, {}, `store.create({ title: 'Mine', cwd: process.cwd() }); store.save(true);`);
  assert.deepStrictEqual(run(dir, DEMO).titles, ['Mine']);
});

test('switching demo mode while running seeds and removes', () => {
  const dir = tmp();
  const on = run(dir, {}, `const config = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'config.js'))});
    config.update({ demo: true }); const a = store.syncDemo(); if (!a.seeded) throw new Error('not seeded');
    config.update({ demo: false }); const b = store.syncDemo(); if (!b.removed.length) throw new Error('nothing removed');`);
  assert.strictEqual(on.n, 0);
  assert.strictEqual(on.repos, null);
});
