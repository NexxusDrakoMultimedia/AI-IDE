'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.IDE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-cfg-'));
const config = require('../lib/config');

test('saved beats environment beats default', () => {
  config._reset();
  delete process.env.INSIGHTS_MODEL;
  assert.deepStrictEqual(config.resolve('insightsModel'), { value: 'claude-opus-5-5', source: 'default' });
  process.env.INSIGHTS_MODEL = 'claude-haiku-5-5';
  assert.deepStrictEqual(config.resolve('insightsModel'), { value: 'claude-haiku-5-5', source: 'env' });
  config.update({ insightsModel: 'claude-sonnet-5-5' });
  assert.deepStrictEqual(config.resolve('insightsModel'), { value: 'claude-sonnet-5-5', source: 'saved' });
  config.update({ insightsModel: null });
  assert.strictEqual(config.resolve('insightsModel').source, 'env');
  delete process.env.INSIGHTS_MODEL;
});

test('old environment variables keep their meaning', () => {
  config._reset();
  process.env.INSIGHTS = 'off';
  process.env.INSIGHTS_TIMEOUT_MS = '60000';
  process.env.SUGGEST_COMPACT_AT = '0.7';
  assert.strictEqual(config.get('insightsAuto'), false);
  assert.strictEqual(config.get('insightsTimeoutSec'), 60);
  assert.strictEqual(Math.round(config.get('compactAtPct')), 70);
  delete process.env.INSIGHTS; delete process.env.INSIGHTS_TIMEOUT_MS; delete process.env.SUGGEST_COMPACT_AT;
});

test('settings persist to the data folder and reload', () => {
  config._reset();
  config.update({ staleHours: 12 });
  const onDisk = JSON.parse(fs.readFileSync(config.FILE, 'utf8'));
  assert.strictEqual(onDisk.staleHours, 12);
  config._reset();
  assert.strictEqual(config.get('staleHours'), 12);
});

test('bad values are refused and nothing is saved', () => {
  config._reset();
  const before = config.get('staleHours');
  assert.throws(() => config.update({ staleHours: 2, compactAtPct: 500 }), /at most 95/);
  assert.strictEqual(config.get('staleHours'), before);
  assert.throws(() => config.update({ permissionMode: 'yolo' }), /must be one of/);
  assert.throws(() => config.update({ insightsAuto: 'yes' }), /on or off/);
  assert.throws(() => config.update({ defaultCwd: 'relative/dir' }), /absolute/);
  assert.throws(() => config.update({ defaultCwd: '/definitely/not/here' }), /not found/);
  assert.throws(() => config.update({ claudeBin: '' }), /cannot be empty/);
  assert.throws(() => config.update({ claudeBin: 'claude\n--x' }), /one line/);
  assert.throws(() => config.update({ port: 9999 }), /when the server starts/);
  assert.throws(() => config.update({ nope: 1 }), /Unknown setting/);
});

test('describe lists every setting with value and source', () => {
  config._reset();
  const d = config.describe();
  assert.strictEqual(d.settings.length, config.SETTINGS.length);
  for (const s of d.settings) {
    assert.ok(['saved', 'env', 'default'].includes(s.source), s.key);
    assert.ok(d.groups.some((g) => g.id === s.group), s.key);
  }
});

test('a failed write leaves the running value unchanged', () => {
  config._reset();
  config.update({ staleHours: 5 });
  // Make the settings file path a non-empty directory so the rename fails.
  fs.rmSync(config.FILE, { force: true });
  fs.mkdirSync(config.FILE);
  fs.writeFileSync(path.join(config.FILE, 'x'), '');
  try {
    assert.throws(() => config.update({ staleHours: 8 }), /Could not save settings/);
    assert.strictEqual(config.get('staleHours'), 5);
  } finally {
    fs.rmSync(config.FILE, { recursive: true, force: true });
  }
});
