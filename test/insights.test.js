'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.IDE_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ide-test-'));
const I = require('../lib/insights');

const session = (transcript) => ({ title: 'T', repo: 'r', transcript });

test('schema requires every card and done only on doable cards', () => {
  assert.deepStrictEqual(I.SCHEMA.required, [...I.CARDS.map((c) => c.key), 'suggestions']);
  for (const c of I.CARDS) assert.strictEqual('done' in I.SCHEMA.properties[c.key].properties, !!c.canBeDone);
});

test('prompt includes user and Claude text, steps and changed files', () => {
  const p = I.buildPrompt(session([
    { kind: 'user', text: 'Make it 600K' },
    { kind: 'steps', label: 'Ran commands', items: ['Set 600K'] },
    { kind: 'diff', file: 'cc/settings.json', lines: [] },
    { kind: 'assistant', text: 'Done everywhere.' },
  ]));
  assert.match(p, /You: Make it 600K/);
  assert.match(p, /\[Claude ran commands: Set 600K\]/);
  assert.match(p, /\[Claude changed cc\/settings.json\]/);
  assert.match(p, /Claude: Done everywhere\./);
  assert.doesNotMatch(p, /left out/);
});

test('long transcripts drop old Claude text but keep every user message', () => {
  const big = 'x'.repeat(50_000);
  const { body, dropped } = I.renderTranscript(session([
    { kind: 'user', text: 'first ask' },
    { kind: 'assistant', text: big },
    { kind: 'assistant', text: big },
    { kind: 'assistant', text: big },
    { kind: 'user', text: 'second ask' },
    { kind: 'assistant', text: 'latest reply' },
  ]));
  assert.ok(dropped >= 1);
  assert.match(body, /first ask/);
  assert.match(body, /second ask/);
  assert.match(body, /latest reply/);
  assert.ok(body.length <= 120_000);
});

test('toCards maps model output, prefixes Done and drops empty cards', () => {
  const cards = I.toCards({
    learn: { body: 'Lesson' },
    todo: { body: 'Ship it', done: true },
    meant: { body: 'Meaning' },
    why: { body: '' },
    change: { body: 'Done: added card', done: true },
    claudemd: { body: 'No change', done: false },
  });
  assert.deepStrictEqual(cards.map((c) => c.title), ['The one thing to learn', 'The one thing to do', 'What your message meant', 'What should change?', 'Should CLAUDE.md change?']);
  assert.strictEqual(cards[1].body, 'Done: Ship it');
  assert.strictEqual(cards[3].body, 'Done: added card');
  assert.strictEqual(cards[0].doable, false);
  assert.strictEqual(cards[4].done, false);
  assert.strictEqual(cards[4].doable, true);
});

test('toSuggestions keeps valid kinds with a prompt, at most two', () => {
  const out = I.toSuggestions({ suggestions: [
    { type: 'claude_md', title: 'Save naming rule', detail: 'd', prompt: 'Add the rule' },
    { type: 'bogus', title: 'x', detail: 'd', prompt: 'p' },
    { type: 'next_step', title: 'No prompt', detail: 'd', prompt: '  ' },
    { type: 'follow_up', title: 'Loose end', detail: 'd', prompt: 'Do it' },
    { type: 'next_step', title: 'Third', detail: 'd', prompt: 'p' },
  ] });
  assert.deepStrictEqual(out.map((x) => x.title), ['Save naming rule', 'Loose end']);
});
