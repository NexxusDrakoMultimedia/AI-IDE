// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const H = require('../public/history');
const S = require('../public/shortcuts');

const tr = [
  { kind: 'user', text: 'one' },
  { kind: 'assistant', text: 'hi' },
  { kind: 'user', text: 'steer', steer: true },
  { kind: 'user', text: '  ' },
  { kind: 'user', text: 'two' },
  { kind: 'user', text: 'two' },
  { kind: 'user', text: '<b>three</b>' },
];

test('prompts keeps user messages only, oldest first, without steers, blanks or repeats', () => {
  assert.deepStrictEqual(H.prompts(tr), ['one', 'two', '<b>three</b>']);
  assert.deepStrictEqual(H.prompts(null), []);
});

test('Up walks back, Down walks forward and the draft comes back past the newest', () => {
  const list = H.prompts(tr);
  let r = H.step(null, list, -1, 'my draft');
  assert.strictEqual(r.value, '<b>three</b>');
  r = H.step(r.state, list, -1, r.value);
  assert.strictEqual(r.value, 'two');
  r = H.step(r.state, list, -1, r.value);
  r = H.step(r.state, list, -1, r.value);
  assert.strictEqual(r.value, 'one'); // stays at the oldest
  r = H.step(r.state, list, 1, r.value);
  r = H.step(r.state, list, 1, r.value);
  assert.strictEqual(r.value, '<b>three</b>');
  r = H.step(r.state, list, 1, r.value);
  assert.strictEqual(r.value, 'my draft');
  assert.strictEqual(H.step(r.state, list, 1, r.value), null);
});

test('editing a recalled prompt starts the walk again, and an empty history does nothing', () => {
  const list = H.prompts(tr);
  const r = H.step(null, list, -1, '');
  const r2 = H.step(r.state, list, -1, r.value + ' edited');
  assert.strictEqual(r2.value, '<b>three</b>');
  assert.strictEqual(r2.state.draft, '<b>three</b> edited');
  assert.strictEqual(H.step(null, [], -1, 'x'), null);
});

test('Up and Down only recall from the first and last line', () => {
  assert.ok(H.onFirstLine('a\nb', 1, 1) && !H.onFirstLine('a\nb', 3, 3));
  assert.ok(H.onLastLine('a\nb', 3, 3) && !H.onLastLine('a\nb', 1, 1));
  assert.ok(!H.onFirstLine('abc', 0, 2));
});

test('a failed resend leaves the draft as it was; text typed meanwhile is kept', () => {
  assert.strictEqual(H.afterResend('', 'last', 'my draft'), 'my draft', 'sent: the draft comes back');
  assert.strictEqual(H.afterResend('last', 'last', 'my draft'), 'my draft', 'failed: the restored prompt is dropped');
  assert.strictEqual(H.afterResend('  last \n', 'last', ''), '', 'failed with no draft: the box is empty');
  assert.strictEqual(H.afterResend('typed meanwhile', 'last', 'my draft'), 'typed meanwhile\n\nmy draft');
  assert.strictEqual(H.afterResend('typed meanwhile', 'last', ''), 'typed meanwhile');
  assert.strictEqual(H.afterResend(null, 'last', 'd'), 'd');
});

test('the keys are in the cheat sheet and the page loads history.js', () => {
  assert.ok(S.SHORTCUTS.some((x) => x.keys.includes('Up') && x.keys.includes('Down')));
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('src="history.js"'));
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(app.includes("'Resend last message'"));
});

test('recall steps aside while the slash menu is open or the key was already handled', () => {
  const key = (o = {}) => ({ key: 'ArrowUp', defaultPrevented: false, isComposing: false, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...o });
  assert.ok(H.recallAllowed(key(), false));
  assert.ok(H.recallAllowed(key({ key: 'ArrowDown' }), false));
  assert.ok(!H.recallAllowed(key(), true), 'the slash menu uses Up and Down');
  assert.ok(!H.recallAllowed(key({ key: 'Enter' }), false));
  assert.ok(!H.recallAllowed(key({ defaultPrevented: true }), false));
  assert.ok(!H.recallAllowed(key({ shiftKey: true }), false));
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'history.js'), 'utf8');
  assert.ok(/recallAllowed\(e, typeof slash !== 'undefined' && slash\.open\)/.test(src));
});
