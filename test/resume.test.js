// SPDX-FileCopyrightText: 2026 Nexxus Drako Multimedia
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-resume-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_ARGS_FILE = path.join(tmp, 'args.jsonl');

const store = require('../lib/store');
const runner = require('../lib/runner');
const resume = require('../lib/resume');
const doctor = require('../lib/doctor');

const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};
const newChat = () => {
  const d = path.join(tmp, `c${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d);
  return store.create({ cwd: d });
};
const idle = (s) => until(() => s.status !== 'working');
const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';

// A chat with an earlier turn (so it has a session id), then a turn whose resume fails.
async function broken() {
  const s = newChat();
  runner.send(s.id, `plain first, token ${SECRET}`);
  await idle(s);
  assert.ok(s.claudeSessionId);
  process.env.FAKE_MISSING_SESSION = '1';
  runner.send(s.id, 'plain second');
  await idle(s);
  delete process.env.FAKE_MISSING_SESSION;
  return s;
}

test('a missing session shows a recovery card, not the raw error', async () => {
  const s = await broken();
  const card = s.transcript.find((t) => t.kind === 'resume-repair');
  assert.ok(card && !card.resolved);
  assert.strictEqual(card.text, 'plain second');
  assert.ok(!s.transcript.some((t) => t.kind === 'warning'), 'no raw stderr warning');
});

test('continue with a summary: fresh session, redacted bounded briefing', async () => {
  const s = await broken();
  const card = s.transcript.find((t) => t.kind === 'resume-repair');
  fs.writeFileSync(process.env.FAKE_ARGS_FILE, '');
  runner.resumeRepair(s.id, card.id, 'briefing');
  await idle(s);
  assert.strictEqual(card.resolved, 'briefing');
  const args = fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(!args[0].includes('--resume'), 'starts a fresh session');
  // The chat shows only what you wrote; the briefing goes to the CLI.
  const shown = s.transcript.filter((t) => t.kind === 'user').pop().text;
  assert.strictEqual(shown, 'plain second');
  const reply = s.transcript.filter((t) => t.kind === 'assistant').pop().text;
  assert.match(reply, /plain first/);
  assert.match(reply, /My new message:\n\nplain second/);
  assert.ok(!reply.includes(SECRET), 'secret redacted');
  assert.ok(s.transcript.some((t) => t.kind === 'assistant' && /echo:/.test(t.text)));
  assert.ok(s.claudeSessionId, 'a new session id was stored');
});

test('retry unchanged resumes the same session and sends the same message', async () => {
  const s = await broken();
  const card = s.transcript.find((t) => t.kind === 'resume-repair');
  fs.writeFileSync(process.env.FAKE_ARGS_FILE, '');
  runner.resumeRepair(s.id, card.id, 'retry');
  await idle(s);
  const args = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8').trim().split('\n')[0]);
  assert.ok(args.includes('--resume'));
  assert.strictEqual(s.transcript.filter((t) => t.kind === 'user').pop().text, 'plain second');
  assert.throws(() => runner.resumeRepair(s.id, card.id, 'retry'), /already/);
});

test('the briefing is size capped', () => {
  const s = { number: 1, title: 'big', transcript: [] };
  for (let i = 0; i < 200; i++) s.transcript.push({ kind: i % 2 ? 'assistant' : 'user', id: `i${i}`, text: 'x'.repeat(3000) });
  const out = resume.briefing(s, 'none', 'go');
  assert.ok(out.length < 20_000, `briefing is ${out.length}`);
  assert.match(out, /earlier messages? left out/);
  assert.ok(resume.isMissing('No conversation found with session ID: abc'));
  assert.ok(!resume.isMissing('rate limited'));
});

test('the setup check lists chats whose session file is gone', async () => {
  const dir = path.join(tmp, 'projects');
  fs.mkdirSync(path.join(dir, 'p1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'p1', 'present-session-1.jsonl'), '{}\n');
  const r = resume.scan([{ number: 1, title: 'has', claudeSessionId: 'present-session-1' }, { number: 2, title: 'lost', claudeSessionId: 'missing-session-2' }], { dir });
  assert.strictEqual(r.count, 1);
  const d = await doctor.check({ port: 1, resume: r });
  const row = d.rows.find((x) => x.id === 'sessions');
  assert.ok(row && row.warn && !row.ok && /lost/.test(row.detail));
  assert.ok(!/files are present/.test(row.label));
  assert.strictEqual((await doctor.check({ port: 1, resume: { count: 0, chats: [] } })).rows.some((x) => x.id === 'sessions'), false);
});
