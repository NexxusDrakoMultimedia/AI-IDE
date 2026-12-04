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

// --- act(): uses a fake runner so no CLI is called ---
const store = require('../lib/store');
function fakeRunner(busy) {
  const calls = { stop: 0, send: [] };
  S.useRunner({ isRunning: () => busy, stop: () => { calls.stop++; busy = false; }, send: (id, text) => calls.send.push([id, text]) });
  return calls;
}
function topicSession(lastIsCard) {
  const s = store.create({ title: 'Payments', cwd: process.cwd() });
  s.transcript.push({ kind: 'user', id: 'a', text: 'pay bills' });
  s.transcript.push({ kind: 'suggestion', id: 'card', type: 'new_topic', state: 'open', title: 'Esc note', forItem: 'a',
    brief: { from: { number: s.number, title: s.title }, ask: 'esc note', justHappened: '', carry: [], repo: null, leftBehind: '' } });
  if (!lastIsCard) s.transcript.push({ kind: 'user', id: 'b', text: 'later message' });
  return s;
}

test('double accept creates one chat', async () => {
  const calls = fakeRunner(true);
  const s = topicSession(true);
  const [r1, r2] = await Promise.allSettled([S.act(s, 'card', 'accept'), S.act(s, 'card', 'accept')]);
  assert.strictEqual(r1.status, 'fulfilled');
  assert.strictEqual(r2.status, 'rejected');
  assert.strictEqual(calls.send.length, 1);
  assert.strictEqual(s.transcript.find((t) => t.id === 'card').state, 'accepted');
});

test('accepting stops the turn only when it is for the card’s message', async () => {
  let calls = fakeRunner(true);
  await S.act(topicSession(true), 'card', 'accept');
  assert.strictEqual(calls.stop, 1);
  calls = fakeRunner(true);
  await S.act(topicSession(false), 'card', 'accept');
  assert.strictEqual(calls.stop, 0);
});

test('a chat moved out of a demo session stays a demo session', async () => {
  fakeRunner(false);
  const s = topicSession(true);
  s.demo = true;
  const { session } = await S.act(s, 'card', 'accept');
  assert.strictEqual(session.demo, true);
});

test('a failed accept reopens the card', async () => {
  S.useRunner({ isRunning: () => false, stop() {}, send() { throw new Error('boom'); } });
  const s = topicSession(true);
  await assert.rejects(S.act(s, 'card', 'accept'), /boom/);
  assert.strictEqual(s.transcript.find((t) => t.id === 'card').state, 'open');
});
