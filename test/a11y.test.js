// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('index.html has polite and assertive live regions', () => {
  const html = read('index.html');
  assert.match(html, /id="livePolite"[^>]*aria-live="polite"/);
  assert.match(html, /id="liveAssertive"[^>]*aria-live="assertive"/);
});

test('every dialog is a modal dialog', () => {
  const html = read('index.html');
  const dialogs = html.match(/<dialog\b[^>]*>/g) || [];
  assert.ok(dialogs.length > 10);
  for (const d of dialogs) assert.match(d, /role="dialog"[^>]*aria-modal="true"|aria-modal="true"[^>]*role="dialog"/, d);
});

test('icon-only buttons have an accessible name', () => {
  const html = read('index.html');
  for (const m of html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)) {
    if (/[A-Za-z0-9]/.test(m[2]) || !m[2].trim()) continue; // empty ones are filled in by script
    assert.match(m[1], /aria-label="[^"]+"/, `unlabelled icon button: ${m[0]}`);
  }
});

test('reduced motion is honoured and status is not colour-only', () => {
  const css = read('styles.css');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation-duration/);
  assert.match(css, /\.sr-only\b/);
  const app = read('app.js');
  assert.match(app, /setAttribute\('role', bad \? 'alert' : 'status'\)/);
  assert.match(app, /function say\(/);
  assert.match(app, /'Error: '/);
});

test('closing a dialog returns focus to what opened it', () => {
  const app = read('app.js');
  assert.match(app, /dialogOpener/);
  assert.match(app, /back\.focus\(\)/);
});
