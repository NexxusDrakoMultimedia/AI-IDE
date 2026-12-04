'use strict';
const test = require('node:test');
const assert = require('node:assert');
const P = require('../lib/parse');

test('describeTool names common tools', () => {
  assert.strictEqual(P.describeTool('Bash', { command: 'ls', description: 'List files' }), 'List files');
  assert.strictEqual(P.describeTool('Read', { file_path: '/a/b/theme.css' }), 'Read theme.css');
  assert.strictEqual(P.describeTool('Edit', { file_path: '/a/x.js' }), 'Edited x.js');
});

test('groupLabel collapses mixed verbs', () => {
  assert.strictEqual(P.groupLabel(['Ran commands', 'Ran commands']), 'Ran commands');
  assert.strictEqual(P.groupLabel(['Ran commands', 'Read files']), 'Worked');
});

test('diffFromTool makes +/- lines relative to cwd', () => {
  const d = P.diffFromTool('Edit', { file_path: '/repo/cc/settings.json', old_string: 'a', new_string: 'b' }, '/repo');
  assert.strictEqual(d.file, 'cc/settings.json');
  assert.deepStrictEqual(d.lines, [{ sign: '-', text: 'a' }, { sign: '+', text: 'b' }]);
  const w = P.diffFromTool('Write', { file_path: '/repo/h.txt', content: 'hi\n' }, '/repo');
  assert.deepStrictEqual(w.lines, [{ sign: '+', text: 'hi' }]);
  assert.strictEqual(P.diffFromTool('Bash', { command: 'ls' }), null);
});

test('contextFromUsage sums input and cache tokens', () => {
  const c = P.contextFromUsage({ input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90, output_tokens: 5 });
  assert.deepStrictEqual(c, { used: 1100, cacheReused: 1000, fresh: 100, out: 5 });
});

test('countQuestions ignores code blocks', () => {
  assert.strictEqual(P.countQuestions('Done. Want me to push? Or wait?\n```\nx?\n```'), 2);
  assert.strictEqual(P.countQuestions('All done.'), 0);
});

test('extractChoice reads a trailing numbered menu', () => {
  const c = P.extractChoice('Build is green.\n\n1. Push to claude-code-ios.\n2. Wait.');
  assert.strictEqual(c.options.length, 2);
  assert.strictEqual(c.sends, '1 — Push to claude-code-ios.');
  assert.strictEqual(P.extractChoice('Just one line.'), null);
});
