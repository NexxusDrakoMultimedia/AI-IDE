// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.IDE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-search-'));
process.env.NO_SEED = '1';
const { search } = require('../lib/search');
const store = require('../lib/store');
const { server } = require('../server');

const KEY = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
const chats = () => [
  { id: 'a', number: 1, title: 'Billing work', repo: 'shop', lastActivity: Date.now(), transcript: [
    { kind: 'user', text: 'Please fix the invoice rounding bug', at: Date.now() },
    { kind: 'assistant', text: `Found it. Do not paste ${KEY} here. The invoice total rounds down.` },
    { kind: 'steps', label: 'Ran', items: ['Ran npm test', 'Read invoice.js'] },
    { kind: 'diff', file: 'invoice.js', lines: [{ sign: '+', text: 'Math.round(total)' }] },
    { kind: 'note', text: 'Pushed branch invoice-fix' },
  ] },
  { id: 'b', number: 2, title: 'Old chat', repo: 'shop', archived: true, lastActivity: 1, transcript: [{ kind: 'user', text: 'invoice question', at: 1 }] },
];

test('finds user, assistant, tool output, diff and note text, archived included, with ids and ranges', () => {
  const r = search(chats(), 'invoice');
  assert.deepStrictEqual(new Set(r.results.map((h) => h.kind)), new Set(['user', 'assistant', 'steps', 'diff', 'note']));
  assert.ok(r.results.some((h) => h.chatId === 'b' && h.archived));
  const u = r.results.find((h) => h.kind === 'user' && h.chatId === 'a');
  assert.strictEqual(u.msgId, 0);
  const [a, b] = u.ranges[0];
  assert.strictEqual(u.snippet.slice(a, b).toLowerCase(), 'invoice');
  assert.ok(!search(chats(), 'invoice', { archived: false }).results.some((h) => h.archived));
});

test('every word must match, user messages outrank tool output, and the limit applies', () => {
  assert.strictEqual(search(chats(), 'invoice zebra').total, 0);
  const r = search(chats(), 'invoice', { limit: 2 });
  assert.strictEqual(r.results.length, 2);
  assert.ok(r.truncated);
  assert.ok(r.results[0].score >= r.results[1].score);
  assert.strictEqual(search(chats(), '   ').results.length, 0);
});

test('secrets are redacted in snippets and cannot be searched for', () => {
  const r = search(chats(), 'paste');
  assert.ok(r.results[0].snippet.includes('[redacted]'));
  assert.ok(!JSON.stringify(r).includes(KEY));
  assert.strictEqual(search(chats(), KEY).total, 0);
});

test('snippets are plain text: markup is returned as is, never as HTML', () => {
  const s = [{ id: 'x', number: 3, title: 't', repo: 'r', transcript: [{ kind: 'user', text: '<img src=x onerror=alert(1)> script' }] }];
  const h = search(s, 'script').results[0];
  assert.ok(h.snippet.includes('<img'));
  assert.ok(!('html' in h));
});

test('the API route searches the saved chats', async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const c = store.create({ title: 'Searchable', cwd: process.env.IDE_DATA_DIR });
    c.transcript.push({ kind: 'user', text: 'needle in a haystack', at: Date.now() });
    const r = await (await fetch(`${base}/api/search?q=needle`)).json();
    assert.strictEqual(r.results.length, 1);
    assert.strictEqual(r.results[0].chatId, c.id);
    assert.strictEqual(r.results[0].msgId, 0);
    assert.strictEqual((await (await fetch(`${base}/api/search`)).json()).results.length, 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
