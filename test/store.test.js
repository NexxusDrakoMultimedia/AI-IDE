// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.IDE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-store-'));
process.env.NO_SEED = '1';
const store = require('../lib/store');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reset = (opts) => {
  fs.rmSync(path.join(process.env.IDE_DATA_DIR, 'backups'), { recursive: true, force: true });
  for (const n of fs.readdirSync(process.env.IDE_DATA_DIR)) if (n.startsWith('state')) fs.rmSync(path.join(process.env.IDE_DATA_DIR, n));
  store._reset({ backupEveryMs: 0, ...opts });
};

test('a save writes whole json and rolls backups, keeping only the newest few', async () => {
  reset();
  store.load();
  for (let i = 0; i < 14; i++) {
    store.create({ title: `chat ${i}`, cwd: process.env.IDE_DATA_DIR });
    store.save(true);
    await sleep(3); // backup names carry milliseconds
  }
  assert.strictEqual(JSON.parse(fs.readFileSync(store.FILE, 'utf8')).sessions.length, 14);
  const { backups, keep } = store.backups();
  assert.strictEqual(backups.length, keep);
  assert.ok(backups[0].mtime >= backups[backups.length - 1].mtime);
  assert.ok(!fs.existsSync(store.FILE + '.tmp'));
});

test('no backup is made inside the interval', () => {
  reset({ backupEveryMs: 3600_000 });
  store.load();
  store.create({ cwd: process.env.IDE_DATA_DIR });
  store.save(true);
  store.create({ cwd: process.env.IDE_DATA_DIR });
  store.save(true);
  assert.ok(store.backups().backups.length <= 1);
});

test('a corrupt file is kept aside and the newest valid backup is loaded', async () => {
  reset();
  store.load();
  store.create({ title: 'keep me', cwd: process.env.IDE_DATA_DIR });
  store.save(true);
  await sleep(3);
  store.save(true); // second save backs up the file holding "keep me"
  const garbage = '{"sessions": [ truncated';
  fs.writeFileSync(store.FILE, garbage);
  store._reset({ backupEveryMs: 0 });
  const st = store.load();
  assert.deepStrictEqual(st.sessions.map((s) => s.title), ['keep me']);
  const b = store.backups();
  assert.strictEqual(b.notice.kind, 'recovered');
  assert.strictEqual(b.quarantined.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(process.env.IDE_DATA_DIR, b.quarantined[0].name), 'utf8'), garbage);
  assert.strictEqual(JSON.parse(fs.readFileSync(store.FILE, 'utf8')).sessions.length, 1);
  store.dismissNotice();
  assert.strictEqual(store.backups().notice, null);
});

test('corrupt file with no backup starts empty, still quarantined, with a notice', () => {
  reset();
  fs.writeFileSync(store.FILE, 'not json');
  assert.deepStrictEqual(store.load().sessions, []);
  const b = store.backups();
  assert.strictEqual(b.notice.kind, 'reset');
  assert.strictEqual(b.quarantined.length, 1);
});

test('a valid json file of the wrong shape counts as corrupt', () => {
  reset();
  fs.writeFileSync(store.FILE, '[1,2,3]');
  store.load();
  assert.strictEqual(store.backups().quarantined.length, 1);
});

test('restore backs up the current file first and swaps the chats in', async () => {
  reset();
  store.load();
  store.create({ title: 'old', cwd: process.env.IDE_DATA_DIR });
  store.save(true);
  await sleep(3);
  store.create({ title: 'new', cwd: process.env.IDE_DATA_DIR });
  store.save(true); // backs up the one-chat file
  await sleep(3);
  const oldest = store.backups().backups.find((b) => b.sessions === 1);
  assert.ok(oldest);
  const r = store.restore(oldest.name);
  assert.match(r.backedUpAs, /before-restore/);
  assert.deepStrictEqual(store.sessions().map((s) => s.title), ['old']);
  const saved = JSON.parse(fs.readFileSync(path.join(store.BACKUP_DIR, r.backedUpAs), 'utf8'));
  assert.deepStrictEqual(saved.sessions.map((s) => s.title), ['old', 'new']); // nothing lost
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(store.FILE, 'utf8')).sessions.map((s) => s.title), ['old']);
});

test('restore rejects path tricks, missing backups and running chats', () => {
  reset();
  store.load();
  assert.throws(() => store.restore('../state.json'), /not a backup name/);
  assert.throws(() => store.restore('state-20200101T000000000Z.json'), /missing/);
  store.create({ cwd: process.env.IDE_DATA_DIR });
  store.save(true);
  store.save(true);
  const name = store.backups().backups[0]?.name;
  if (name) {
    store.sessions()[0].status = 'working';
    assert.throws(() => store.restore(name), /still running/);
  }
});
