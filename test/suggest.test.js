'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.IDE_DATA_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ide-test-'));
process.env.NO_SEED = '1';
const S = require('../lib/suggest');

const base = () => ({ id: 'x', number: 7, title: 'Chat', repo: 'r', context: { used: 0, total: 1000 }, transcript: [] });

test('briefText renders the handoff like the card', () => {
  const t = S.briefText({
    from: { number: 8806, title: 'Select Health payments' },
    ask: 'esc interrupt note',
    justHappened: 'You pressed Esc.',
    carry: ['logs/2026-12-01.log'],
    repo: { name: 'claude-code-ide', build: 213, uncommitted: 0 },
    leftBehind: 'portal check',
  });
  assert.match(t, /^Picking up from session 8806 \(Select Health payments\)\. Your ask: "esc interrupt note"/);
  assert.match(t, /- Repo: claude-code-ide, Build 213, clean/);
  assert.match(t, /- Left behind there: portal check; not carried over/);
});

test('insert places a card after its message, else before a trailing Thinking', () => {
  const s = base();
  s.transcript = [{ kind: 'user', id: 'u1', text: 'a' }, { kind: 'assistant', text: 'b' }, { kind: 'thinking' }];
  S.insert(s, { kind: 'suggestion', id: 'c1' }, 'u1');
  assert.strictEqual(s.transcript[1].id, 'c1');
  S.insert(s, { kind: 'suggestion', id: 'c2' });
  assert.strictEqual(s.transcript[3].id, 'c2');
  assert.strictEqual(s.transcript[4].kind, 'thinking');
});

test('addFromInsights expires old open cards and never repeats a title', () => {
  const s = base();
  S.addFromInsights(s, [{ type: 'next_step', title: 'Run tests', detail: '', prompt: 'p' }]);
  S.addFromInsights(s, [{ type: 'next_step', title: 'Run tests', detail: '', prompt: 'p' }, { type: 'claude_md', title: 'Save rule', detail: '', prompt: 'p' }]);
  const cards = s.transcript.filter((t) => t.kind === 'suggestion');
  assert.deepStrictEqual(cards.map((c) => [c.title, c.state]), [['Run tests', 'expired'], ['Save rule', 'open']]);
});

test('afterTurn offers compact once past the threshold, not again while open', () => {
  const s = base();
  S.afterTurn(s);
  assert.strictEqual(s.transcript.length, 0);
  s.context.used = 600;
  S.afterTurn(s);
  S.afterTurn(s);
  assert.strictEqual(s.transcript.filter((t) => t.type === 'compact').length, 1);
});

test('topic prompt leaves out the new message from the recent chat', () => {
  const s = base();
  s.transcript = [{ kind: 'user', text: 'old ask' }, { kind: 'assistant', text: 'reply' }, { kind: 'user', text: 'new ask' }];
  const p = S.topicPrompt(s, 'new ask');
  const recent = p.split('<recent_chat>')[1].split('</recent_chat>')[0];
  assert.match(recent, /old ask/);
  assert.doesNotMatch(recent, /new ask/);
});

test('no loose-end card when a new-topic card covers the latest message', () => {
  const s = base();
  s.transcript = [{ kind: 'user', id: 'u1', text: 'mortgage?' }, { kind: 'suggestion', id: 'n', type: 'new_topic', state: 'open', title: 'Mortgage', forItem: 'u1' }];
  S.addFromInsights(s, [{ type: 'follow_up', title: 'Mortgage later', detail: '', prompt: 'p' }, { type: 'next_step', title: 'Go on', detail: '', prompt: 'p' }]);
  assert.deepStrictEqual(s.transcript.filter((t) => t.kind === 'suggestion').map((t) => t.type), ['new_topic', 'next_step']);
});
