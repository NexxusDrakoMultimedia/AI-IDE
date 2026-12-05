// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const T = require('../public/transcript-diff');

const e = (key, html = key) => ({ key, html });

test('keys use the item id, else the position', () => {
  assert.strictEqual(T.keyOf({ id: 'ap1' }, 3), 'id:ap1');
  assert.strictEqual(T.keyOf({ kind: 'note' }, 3), 'i:3');
  assert.strictEqual(T.keyOf({ id: '' }, 0), 'i:0');
  assert.strictEqual(T.keyOf(null, 7), 'i:7');
});

test('an unchanged transcript produces no operations', () => {
  const a = [e('i:0'), e('i:1')];
  assert.deepStrictEqual(T.diff(a, a.map((x) => ({ ...x }))), []);
});

test('a streaming reply updates one item and appends the next', () => {
  const prev = [e('i:0', 'a'), e('i:1', 'b1')];
  const next = [e('i:0', 'a'), e('i:1', 'b12'), e('i:2', 'c')];
  const ops = T.diff(prev, next);
  assert.deepStrictEqual(ops, [
    { op: 'update', key: 'i:1', html: 'b12' },
    { op: 'insert', key: 'i:2', html: 'c', before: null },
  ]);
  assert.deepStrictEqual(T.apply(prev, ops), next);
});

test('removal, insertion in the middle and reordering all reach the target', () => {
  const cases = [
    [[e('a'), e('b'), e('c')], [e('a'), e('c')]],
    [[e('a'), e('c')], [e('a'), e('b'), e('c')]],
    [[e('a'), e('b'), e('c')], [e('c'), e('a'), e('b')]],
    [[e('a'), e('b', '1'), e('c')], [e('c', '2'), e('x'), e('b', '1')]],
    [[], [e('a'), e('b')]],
    [[e('a')], []],
  ];
  for (const [prev, next] of cases) assert.deepStrictEqual(T.apply(prev, T.diff(prev, next)), next);
});

test('random edits always reproduce the target list', () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed % n);
  for (let round = 0; round < 200; round++) {
    const pool = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const pick = () => pool.filter(() => rnd(2)).sort(() => rnd(3) - 1).map((k) => e(k, String(rnd(3))));
    const prev = pick();
    const next = pick();
    assert.deepStrictEqual(T.apply(prev, T.diff(prev, next)), next);
  }
});

test('windowing shows the newest items and reveals more in steps', () => {
  assert.strictEqual(T.windowStart(50, 0), 0);
  assert.strictEqual(T.windowStart(T.WINDOW, 0), 0);
  assert.strictEqual(T.windowStart(T.WINDOW + 5, 0), 5);
  assert.strictEqual(T.windowStart(1000, T.STEP), 1000 - T.WINDOW - T.STEP);
  assert.strictEqual(T.windowStart(10, 5000), 0);
  assert.strictEqual(T.windowStart(1000, -5), 1000 - T.WINDOW);
  assert.strictEqual(T.windowStart(1000, 'x'), 1000 - T.WINDOW);
});

test('extraToShow brings a hidden item into the window', () => {
  const total = 1000;
  assert.strictEqual(T.extraToShow(total, 900), 0);
  const extra = T.extraToShow(total, 10);
  assert.ok(T.windowStart(total, extra) <= 10);
  assert.ok(T.windowStart(total, extra - 1) > 10 || extra === 0);
  assert.strictEqual(T.extraToShow(total, -1), 0);
  assert.strictEqual(T.extraToShow(total, 5000), 0);
});

test('the page loads the helper before app.js and no longer rebuilds the transcript with innerHTML', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('transcript-diff.js') > 0 && html.indexOf('transcript-diff.js') < html.indexOf('src="app.js"'));
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(!/\$\('transcript'\)\.innerHTML|box\.innerHTML = s\.transcript/.test(app));
  assert.match(app, /Markdown\.render\(t\.text\)/); // replies still go through the markdown renderer
});

test('Find in this chat reveals the hidden earlier items before it searches the page', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const find = read('features2.js');
  const body = find.slice(find.indexOf('function applyFind'), find.indexOf('function showHit'));
  assert.ok(body.indexOf('revealAll()') > 0 && body.indexOf('revealAll()') < body.indexOf('createTreeWalker'));
  const app = read('app.js');
  const fn = app.slice(app.indexOf('function revealAll'), app.indexOf('function rememberedText'));
  assert.ok(/windowStart\(/.test(fn) && /tr\.extra\.set\(s\.id, s\.transcript\.length\)/.test(fn));
  // Everything is shown once extra covers the whole transcript.
  assert.strictEqual(T.windowStart(1000, 1000), 0);
});
