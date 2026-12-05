// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const S = require('../public/shortcuts');

const GROUPS = [['pinned', null], ['waiting', 'W'], ['active', 'A'], ['chats', 'C'], ['archived', 'X']];
const groupOf = (s) => s.g;
const mk = (id, g, lastActivity = 0, number = 0) => ({ id, g, lastActivity, number });

test('next, previous and next-waiting walk the list order and wrap', () => {
  const order = S.listOrder([mk('a', 'chats', 1), mk('w1', 'waiting', 5), mk('w2', 'waiting', 9), mk('p', 'pinned', 0, 1), mk('x', 'archived')], groupOf, GROUPS, 0);
  assert.deepStrictEqual(order.map((o) => o.s.id), ['p', 'w2', 'w1', 'a', 'x']);
  assert.strictEqual(S.pick(order, 'p', 1), 'w2');
  assert.strictEqual(S.pick(order, 'p', -1), 'x');
  assert.strictEqual(S.pick(order, 'x', 1), 'p');
  assert.strictEqual(S.pick(order, 'a', 1, true), 'w2');
  assert.strictEqual(S.pick(order, 'w2', 1, true), 'w1');
  assert.strictEqual(S.pick(order, 'w1', 1, true), 'w2');
  assert.strictEqual(S.pick(order, null, 1), 'p');
});

test('next-waiting does nothing when only the open chat is waiting', () => {
  const order = S.listOrder([mk('w', 'waiting'), mk('a', 'chats')], groupOf, GROUPS, 0);
  assert.strictEqual(S.pick(order, 'w', 1, true), null);
  assert.strictEqual(S.pick([], 'w', 1), null);
});

test('plain keys never fire while typing or with a modifier', () => {
  const k = (key, extra = {}) => ({ key, target: { tagName: 'DIV' }, ...extra });
  assert.strictEqual(S.actionFor(k(']')), 'next');
  assert.strictEqual(S.actionFor(k('[')), 'prev');
  assert.strictEqual(S.actionFor(k('w')), 'waiting');
  assert.strictEqual(S.actionFor(k('?')), 'help');
  for (const tag of ['INPUT', 'TEXTAREA', 'SELECT']) assert.strictEqual(S.actionFor({ key: ']', target: { tagName: tag } }), null);
  assert.strictEqual(S.actionFor({ key: ']', target: { tagName: 'DIV', isContentEditable: true } }), null);
  assert.strictEqual(S.actionFor(k('k', { ctrlKey: true })), null);
  assert.strictEqual(S.actionFor(k('j', { metaKey: true })), null);
  assert.strictEqual(S.actionFor(k('w', { ctrlKey: true })), null);
});

test('the cheat sheet lists every binding, escaped, and keeps the existing ones', () => {
  const html = S.sheetHtml((s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  for (const x of S.SHORTCUTS) {
    assert.ok(html.includes(x.label), x.label);
    for (const key of x.keys) assert.ok(html.includes(`<kbd>${key}</kbd>`), key);
  }
  const all = S.SHORTCUTS.flatMap((x) => x.keys).join(' ');
  assert.ok(all.includes('Ctrl/Cmd+K') && all.includes('Ctrl/Cmd+J'));
  // No new plain key may collide with another entry.
  const plain = S.SHORTCUTS.map((x) => x.plain).filter(Boolean);
  assert.strictEqual(new Set(plain).size, plain.length);
});

test('the page loads shortcuts.js and has the cheat sheet dialog', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('src="shortcuts.js"') && html.includes('id="keysDialog"') && html.includes('id="keysBody"'));
});
