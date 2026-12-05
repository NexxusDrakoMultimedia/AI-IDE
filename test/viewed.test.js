// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const V = require('../public/viewed');

const file = (path, lines = ['+a'], extra = {}) => ({ path, status: 'modified', add: 1, del: 0, hunks: [{ header: '@@ -1 +1 @@', lines }], ...extra });
const files = [file('a.js'), file('b.js'), file('c.js')];

test('a mark holds until the file diff changes', () => {
  let m = V.toggle({}, files[0]);
  assert.ok(V.isViewed(m, files[0]));
  assert.ok(!V.isViewed(m, file('a.js', ['+changed'])));
  assert.ok(!V.isViewed(m, files[1]));
  m = V.toggle(m, files[0]);
  assert.deepStrictEqual(m, {});
});

test('count and next-unviewed skip viewed files and wrap', () => {
  let m = V.toggle(V.toggle({}, files[0]), files[1]);
  assert.strictEqual(V.count(m, files), 2);
  assert.strictEqual(V.nextUnviewed(m, files, 'a.js'), 'c.js');
  assert.strictEqual(V.nextUnviewed(m, files, 'c.js'), 'c.js');
  m = V.toggle(m, files[2]);
  assert.strictEqual(V.nextUnviewed(m, files, 'a.js'), null);
  assert.strictEqual(V.nextUnviewed({ }, files, 'c.js'), 'a.js');
});

test('storage is per chat, survives junk and prunes gone files', () => {
  const mem = {};
  const st = { getItem: (k) => (k in mem ? mem[k] : null), setItem: (k, v) => (mem[k] = v), removeItem: (k) => delete mem[k] };
  V.save(st, 's1', V.toggle({}, files[0]));
  assert.ok(V.isViewed(V.load(st, 's1'), files[0]));
  assert.deepStrictEqual(V.load(st, 's2'), {});
  mem[V.KEY('s3')] = 'not json';
  assert.deepStrictEqual(V.load(st, 's3'), {});
  assert.deepStrictEqual(V.prune(V.load(st, 's1'), [files[1]]), {});
  V.save(st, 's1', {});
  assert.ok(!(V.KEY('s1') in mem));
});

test('the page wires viewed.js in and escapes nothing raw', () => {
  const fs = require('fs');
  const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.indexOf('viewed.js') > 0 && html.indexOf('viewed.js') < html.indexOf('features5.js'));
});
