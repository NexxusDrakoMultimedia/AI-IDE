// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { make } = require('../public/drafts');

function fakeStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
  };
}

test('drafts are independent per chat and survive a reload', () => {
  const st = fakeStorage();
  const a = make(st);
  a.set('s1', 'half a message');
  a.set('s2', '<img src=x onerror=alert(1)>');
  const b = make(st); // a fresh page over the same storage
  assert.strictEqual(b.get('s1'), 'half a message');
  assert.strictEqual(b.get('s2'), '<img src=x onerror=alert(1)>');
  assert.strictEqual(b.get('s3'), '');
});

test('an empty or blank draft is removed, which is how send clears it', () => {
  const st = fakeStorage();
  const d = make(st);
  d.set('s1', 'hello');
  d.set('s1', '');
  assert.strictEqual(st.length, 0);
  d.set('s1', '   ');
  assert.strictEqual(st.length, 0);
});

test('prune drops drafts for deleted chats and leaves other keys alone', () => {
  const st = fakeStorage();
  const d = make(st);
  st.setItem('tabs', '{}');
  d.set('keep', 'a');
  d.set('gone', 'b');
  d.prune(new Set(['keep']));
  assert.strictEqual(d.get('keep'), 'a');
  assert.strictEqual(d.get('gone'), '');
  assert.strictEqual(st.getItem('tabs'), '{}');
});

test('blocked storage never throws', () => {
  const bad = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() { throw new Error('x'); }, key() { throw new Error('x'); }, length: 1 };
  const d = make(bad);
  d.set('s1', 'x');
  assert.strictEqual(d.get('s1'), '');
  d.remove('s1');
  d.prune(new Set());
});
