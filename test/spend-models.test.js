// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiide-spendm-'));
process.env.IDE_DATA_DIR = tmp;
process.env.NO_SEED = '1';
const store = require('../lib/store');
const config = require('../lib/config');
const spend = require('../lib/spend');
const alerts = require('../lib/alerts');

test('spend by model and effort with tokens, cache hit rate and the pr kind', () => {
  store.load().spend = [];
  spend.record({ kind: 'chat', usd: 0.5, model: 'opus', effort: 'high', tokens: { input: 100, output: 50, cacheRead: 700, cacheWrite: 200 } });
  spend.record({ kind: 'chat', usd: 0.25, model: 'opus', effort: 'high', tokens: { input: 100, output: 10, cacheRead: 100, cacheWrite: 0 } });
  spend.record({ kind: 'chat', usd: 0.1, model: 'haiku', effort: '', tokens: { input: 10, output: 5 } });
  spend.record({ kind: 'pr', usd: 0.05 });
  const sum = spend.summary(7);
  const opus = sum.models.find((m) => m.model === 'opus');
  assert.strictEqual(opus.effort, 'high');
  assert.ok(Math.abs(opus.usd - 0.75) < 1e-9);
  assert.strictEqual(opus.input, 200);
  assert.strictEqual(opus.cacheRead, 800);
  assert.ok(Math.abs(opus.cacheHitRate - 800 / 1200) < 1e-9);
  assert.strictEqual(sum.models[0].model, 'opus', 'biggest spend first');
  assert.ok(sum.models.find((m) => m.model === 'Unknown'), 'entries without a model are grouped');
  assert.ok(sum.days[sum.days.length - 1].pr >= 0.05, 'pr is its own kind');
});

test('forecast projects the day from the pace and warns once a day', () => {
  store.load().spend = [];
  delete store.load().spendForecastDay;
  config.update({ dailyBudgetUsd: 10, dailyBudgetForecast: true });
  const events = [];
  spend.onEvent((e) => events.push(e));
  // Too little history: no extrapolation.
  spend.record({ kind: 'chat', usd: 0.1 });
  assert.strictEqual(spend.forecast().perHour, 0);
  // Fake an earlier start so the pace is high.
  const log = store.load().spend;
  const sinceMidnight = Date.now() - new Date().setHours(0, 0, 0, 0);
  if (sinceMidnight < 3600e3) return; // too near midnight for a pace to exist
  log[0].t = Date.now() - Math.min(2 * 3600e3, sinceMidnight - 1000);
  const midnightSoon = new Date();
  midnightSoon.setHours(23, 59, 59, 0);
  if (midnightSoon.getTime() - Date.now() < 3600e3) return; // too near midnight to test projection
  // Record with a huge budget so nothing fires, then set the budget halfway between what is
  // spent and where the day is heading. That holds at any time of day, unlike a fixed amount.
  config.update({ dailyBudgetUsd: 10000 });
  spend.record({ kind: 'chat', usd: 1 });
  const f = spend.forecast();
  assert.ok(f.perHour > 0.5 && f.projected > f.spent + 0.1);
  assert.strictEqual(events.filter((e) => e.type === 'forecast').length, 0, 'no warning while the budget is far off');
  config.update({ dailyBudgetUsd: f.spent + (f.projected - f.spent) / 2 });
  spend.record({ kind: 'chat', usd: 0.001 });
  assert.strictEqual(events.filter((e) => e.type === 'forecast').length, 1, 'warns when the pace points over the budget');
  spend.record({ kind: 'chat', usd: 0.001 });
  assert.strictEqual(events.filter((e) => e.type === 'forecast').length, 1, 'only once a day');
  config.update({ dailyBudgetUsd: 0 });
});

test('notify sends nothing without an alert address', () => {
  config.update({ alertUrl: '' });
  assert.strictEqual(alerts.notify({ kind: 'budget', problem: true, title: 't', text: 'x' }), false);
});

test('forecast maths with a fixed clock', () => {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  store.load().spend = [{ t: noon.getTime() - 2 * 3600e3, s: null, r: null, k: 'chat', u: 2 }];
  config.update({ dailyBudgetUsd: 20 });
  const f = spend.forecast(noon.getTime()); // $1 an hour, 12 hours left
  assert.ok(Math.abs(f.perHour - 1) < 1e-9);
  assert.ok(Math.abs(f.projected - 14) < 1e-9);
  assert.ok(!f.over && f.runsOutAt === null);
  config.update({ dailyBudgetUsd: 5 });
  const g = spend.forecast(noon.getTime());
  assert.ok(g.over);
  assert.ok(Math.abs(g.runsOutAt - (noon.getTime() + 3 * 3600e3)) < 1000);
  config.update({ dailyBudgetUsd: 0 });
});
