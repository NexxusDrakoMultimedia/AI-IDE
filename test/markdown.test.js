// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { render } = require('../public/markdown');

test('headings, paragraphs, emphasis and inline code', () => {
  const h = render('# Title\n\nSome **bold**, *italic* and `a<b` code.\nsecond line');
  assert.match(h, /<h1 class="md-h">Title<\/h1>/);
  assert.match(h, /<strong>bold<\/strong>, <em>italic<\/em> and <code>a&lt;b<\/code> code\.<br>second line/);
});

test('lists and blockquotes', () => {
  assert.strictEqual(render('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
  assert.strictEqual(render('3. a\n4. b'), '<ol start="3"><li>a</li><li>b</li></ol>');
  assert.strictEqual(render('> quoted *x*'), '<blockquote><p>quoted <em>x</em></p></blockquote>');
});

test('fenced code keeps its text, shows the language and has a Copy button', () => {
  const h = render('```js\nif (a < b) { **x** }\n```\nafter');
  assert.match(h, /<span class="md-lang">js<\/span>/);
  assert.match(h, /data-md-copy/);
  assert.match(h, /<pre><code>if \(a &lt; b\) \{ \*\*x\*\* \}<\/code><\/pre>/);
  assert.match(h, /<p>after<\/p>/);
});

test('unterminated and nested fences do not escape', () => {
  const open = render('```html\n<script>alert(1)</script>');
  assert.ok(!open.includes('<script'));
  assert.match(open, /&lt;script&gt;/);
  const nested = render('````md\n```js\nx\n```\n````\nok');
  assert.match(nested, /<code>```js\nx\n```<\/code>/);
  assert.match(nested, /<p>ok<\/p>/);
});

test('raw HTML is escaped', () => {
  const h = render('<script>alert(1)</script> <img src=x onerror=alert(1)>');
  assert.ok(!/<script|<img/.test(h));
  assert.match(h, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('only http, https and mailto links become links', () => {
  const ok = render('[a](https://example.com/x?q=1&r=2) [m](mailto:a@b.c)');
  assert.match(ok, /<a href="https:\/\/example\.com\/x\?q=1&amp;r=2" target="_blank" rel="noopener noreferrer">a<\/a>/);
  assert.match(ok, /<a href="mailto:a@b\.c"/);
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', '//evil.com', '/relative', 'java%0ascript:x', 'javascript&colon;alert(1)']) {
    const h = render(`[x](${bad})`);
    assert.ok(!h.includes('<a '), bad);
  }
});

test('attribute injection in a link is neutralised', () => {
  const h = render('[x](https://a.com/"onmouseover="alert(1))');
  assert.ok(!/<a [^>]*onmouseover/.test(h) || !h.includes('"onmouseover="'));
  const h2 = render('[x"onclick="y](https://a.com) [<b>](https://a.com/\'x)');
  assert.ok(!/"onclick="/.test(h2));
  assert.ok(!h2.includes('<b>'));
});

test('emphasis cannot reach into a link href', () => {
  const h = render('[a](https://x.com/*b*/*c*)');
  assert.match(h, /href="https:\/\/x\.com\/\*b\*\/\*c\*"/);
});

test('placeholder characters in the text are not special', () => {
  assert.ok(!render('\u00000\u0000 [a](https://x.com)').includes('undefined'));
});

test('non-strings and empty input are fine', () => {
  assert.strictEqual(render(null), '');
  assert.strictEqual(render(''), '');
  assert.strictEqual(render(42), '<p>42</p>');
});

test('the page loads markdown.js before app.js and the assistant item uses it', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.ok(html.indexOf('markdown.js') > 0 && html.indexOf('markdown.js') < html.indexOf('app.js'));
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  assert.match(app, /t-assistant[^`]*\$\{Markdown\.render\(t\.text\)\}/);
});
