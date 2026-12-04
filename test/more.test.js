'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-more-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_USAGE = '1';

const store = require('../lib/store');
const runner = require('../lib/runner');
const files = require('../lib/files');
const terminal = require('../lib/terminal');
const schedule = require('../lib/schedule');
const { toMarkdown } = require('../lib/exportmd');

const until = async (fn, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};
function repo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\nthree\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return g;
}

test('replies stream in, a message sent mid-turn is read in the same process, usage and capabilities are kept', async () => {
  process.env.FAKE_DELAY = '400';
  const dir = path.join(tmp, 'stream');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'plain first');
  // The reply streams in two pieces; wait until both have arrived.
  const live = await until(() => s.transcript.find((t) => t.kind === 'assistant' && t.live && t.text.length > 4));
  assert.match(live.text, /^echo: plain first/);
  runner.send(s.id, 'plain second'); // steers: goes into the running CLI
  const steer = s.transcript.find((t) => t.kind === 'user' && t.steer);
  assert.ok(steer, 'marked as sent mid-turn');
  await until(() => s.status !== 'working');
  const replies = s.transcript.filter((t) => t.kind === 'assistant').map((t) => t.text);
  assert.deepStrictEqual(replies, ['echo: plain first', 'echo: plain second']);
  assert.ok(!s.transcript.some((t) => t.live), 'no live item left behind');
  assert.ok(steer.done, 'the mid-turn message was read');
  assert.ok(Math.abs(s.cost - 0.002) < 1e-9, `cost counted once per turn, got ${s.cost}`);
  assert.deepStrictEqual(s.capabilities.tools, ['Read', 'Write', 'Bash']);
  assert.deepStrictEqual(s.capabilities.mcp, [{ name: 'docs', status: 'connected' }]);
  assert.deepStrictEqual(s.capabilities.commands, ['compact', 'review']);
  assert.strictEqual(runner.usage().fiveHour.used, 0.42);
  delete process.env.FAKE_DELAY;
});

test('fork copies the transcript and resumes with --fork-session once', async () => {
  const src = store.sessions().find((x) => x.capabilities);
  const f = runner.fork(src.id);
  assert.notStrictEqual(f.id, src.id);
  assert.match(f.title, /^Fork of /);
  assert.strictEqual(f.transcript.filter((t) => t.kind === 'assistant').length, 2);
  assert.strictEqual(f.claudeSessionId, src.claudeSessionId);
  assert.ok(f.forkPending);
  const forkAt = f.forkAt;
  assert.strictEqual(forkAt, src.lastMessageUuid, 'branches where the original is now');
  assert.ok(forkAt);
  f.transcript[0].text = 'changed';
  assert.notStrictEqual(src.transcript[0].text, 'changed', 'deep copy');
  runner.send(f.id, 'plain in the fork');
  await until(() => f.status !== 'working');
  assert.ok(!f.forkPending, 'cleared once the CLI starts the new session');
  assert.strictEqual(f.claudeSessionId, 'fake-fork-session');
  assert.strictEqual(src.claudeSessionId, 'fake-session', 'the original keeps its own conversation');
  assert.strictEqual(f.forkAt, undefined, 'used once');
  assert.strictEqual(f.transcript.filter((t) => t.kind === 'assistant').pop().text, `echo: plain in the fork (forked at ${forkAt})`);
});

test('file viewer reads files inside the chat only and marks changed lines', async () => {
  const dir = path.join(tmp, 'files');
  repo(dir);
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\nTWO\nthree\nfour\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'hi\n');
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'secret');
  fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(dir, 'link.txt'));
  const s = store.create({ cwd: dir });
  const f = await files.read(s, 'a.js');
  assert.deepStrictEqual(f.changes.added.sort(), [2, 4]);
  assert.strictEqual(f.status, 'modified');
  assert.strictEqual(f.lang, 'js');
  assert.strictEqual((await files.read(s, 'new.txt')).status, 'new');
  await assert.rejects(files.read(s, '../outside.txt'), /only opens files inside/);
  await assert.rejects(files.read(s, 'link.txt'), /only opens files inside/);
  await assert.rejects(files.read(s, '/etc/passwd'), /only opens files inside/);
  await assert.rejects(files.read(s, 'nope.js'), /Not found/);
  assert.deepStrictEqual(files.changedLines('@@ -3,2 +2,0 @@\n'), { added: [], removedAt: [2] });
});

test('terminal runs commands in the chat folder, keeps cd, and Ctrl+C stops a command', async () => {
  const dir = path.join(tmp, 'term');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  const s = store.create({ cwd: dir });
  const events = [];
  terminal.onEvent((e) => e.id === s.id && events.push(e));
  terminal.run(s, 'cd sub && echo hello');
  await until(() => events.some((e) => e.running === false));
  assert.match(terminal.state(s).buffer, /\$ cd sub && echo hello\nhello\n/);
  assert.strictEqual(fs.realpathSync.native(terminal.state(s).cwd), fs.realpathSync.native(path.join(dir, 'sub')));
  events.length = 0;
  terminal.run(s, 'sleep 20');
  assert.throws(() => terminal.run(s, 'ls'), /still running/);
  assert.ok(terminal.signal(s));
  await until(() => events.some((e) => e.running === false));
  assert.match(terminal.state(s).buffer, /\[stopped: SIGINT\]/);
  events.length = 0;
  terminal.run(s, 'exit 3');
  await until(() => events.some((e) => e.running === false));
  assert.match(terminal.state(s).buffer, /\[exit 3\]/);
  terminal.clear(s);
  assert.strictEqual(terminal.state(s).buffer, '');
  terminal.close(s.id);
});

test('schedules: validation, next run times, runs and skips', async () => {
  assert.throws(() => schedule.validate({ every: 'monthly', time: '09:00', text: 'x' }), /how often/);
  assert.throws(() => schedule.validate({ every: 'daily', time: '9am', text: 'x' }), /HH:MM/);
  assert.throws(() => schedule.validate({ every: 'weekly', time: '09:00', text: 'x' }), /day of the week/);
  assert.throws(() => schedule.validate({ every: 'daily', time: '09:00', text: ' ' }), /message/);
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
  const fri = at(2026, 12, 4, 10, 0); // Friday 10:00 local
  assert.strictEqual(schedule.nextRun({ every: 'hourly', time: '00:15' }, fri), at(2026, 12, 4, 10, 15));
  assert.strictEqual(schedule.nextRun({ every: 'daily', time: '09:00' }, fri), at(2026, 12, 5, 9, 0));
  assert.strictEqual(schedule.nextRun({ every: 'daily', time: '11:00' }, fri), at(2026, 12, 4, 11, 0));
  assert.strictEqual(schedule.nextRun({ every: 'weekdays', time: '09:00' }, fri), at(2026, 12, 7, 9, 0));
  assert.strictEqual(schedule.nextRun({ every: 'weekly', time: '09:00', day: 3 }, fri), at(2026, 12, 9, 9, 0));
  assert.strictEqual(schedule.nextRun({ every: 'daily', time: '10:00' }, fri), at(2026, 12, 5, 10, 0), 'strictly after');

  const dir = path.join(tmp, 'sched');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  const sent = [];
  let busy = false;
  schedule.start({ send: (id, text) => sent.push([id, text]), isRunning: () => busy, changed: () => {} }, 1e9);
  schedule.set(s, { every: 'daily', time: '09:00', text: 'plain ping' });
  assert.ok(s.schedule.nextRun > Date.now());
  s.schedule.nextRun = Date.now() - 1000;
  schedule.tick();
  assert.deepStrictEqual(sent, [[s.id, 'plain ping']]);
  assert.ok(s.schedule.lastRun && s.schedule.nextRun > Date.now());
  busy = true;
  s.schedule.nextRun = Date.now() - 1000;
  schedule.tick();
  assert.strictEqual(sent.length, 1);
  assert.match(s.transcript[s.transcript.length - 1].text, /Skipped .*the chat was busy/);
  busy = false;
  s.schedule.nextRun = Date.now() - 7 * 3600e3;
  schedule.tick();
  assert.strictEqual(sent.length, 1, 'a run missed long ago is not made up');
  schedule.set(s, { remove: true });
  assert.strictEqual(s.schedule, undefined);
  schedule.stop();
});

test('Markdown export', () => {
  const s = store.create({ title: 'Fix `login`', cwd: tmp });
  s.transcript.push({ kind: 'user', text: 'hello', at: 0 }, { kind: 'assistant', text: 'Hi ```code```' }, { kind: 'diff', file: 'a.js', lines: [{ sign: '+', text: 'x' }] }, { kind: 'approval', summary: 'Run npm test', state: 'denied' });
  const md = toMarkdown(s);
  assert.match(md, /^# \d{4}: Fix `login`/);
  assert.match(md, /## You/);
  assert.match(md, /````diff\n\+ x\n````|```diff\n\+ x\n```/);
  assert.match(md, /Claude asked to run npm test: denied/);
  assert.ok(!/<details>/.test(toMarkdown(s, { steps: false })) && !/a\.js/.test(toMarkdown(s, { steps: false })));
});

test('a queued message that needs approval can still be answered; errors and live text do not leak between turns', async () => {
  process.env.FAKE_DELAY = '300';
  const dir = path.join(tmp, 'steer2');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'plain one');
  await until(() => s.transcript.some((t) => t.live));
  runner.send(s.id, 'write it');
  const card = await until(() => s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending'));
  runner.answer(s.id, card.id, 'allow');
  await until(() => s.status !== 'working');
  assert.match(s.transcript.filter((t) => t.kind === 'assistant').pop().text, /^decision=allow/);
  assert.ok(!s.transcript.some((t) => t.kind === 'warning'));
  delete process.env.FAKE_DELAY;

  // A blank streamed block is dropped, not left live or matched to the next block.
  const proc = { live: [] };
  const t = store.create({ cwd: dir });
  runner.handleEvent(t, { type: 'stream_event' }, () => {}, () => {}, proc);
  const a = { kind: 'assistant', text: '\n\n', live: true };
  const b = { kind: 'assistant', text: 'Do', live: true };
  t.transcript.push(a, b);
  proc.live.push(a, b);
  runner.handleEvent(t, { type: 'assistant', message: { content: [{ type: 'text', text: '\n\n' }, { type: 'text', text: 'Done' }] } }, () => {}, () => {}, proc);
  const replies = t.transcript.filter((x) => x.kind === 'assistant');
  assert.deepStrictEqual(replies.map((x) => [x.text, !!x.live]), [['Done', false]]);
});

test('stopping mid-stream leaves no live cursor', async () => {
  process.env.FAKE_DELAY = '2000';
  const dir = path.join(tmp, 'stopstream');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'plain long');
  await until(() => s.transcript.some((t) => t.live));
  runner.stop(s.id);
  await until(() => s.status !== 'working');
  assert.ok(!s.transcript.some((t) => t.live));
  delete process.env.FAKE_DELAY;
});

test('a chat whose folder is gone refuses messages instead of running elsewhere', () => {
  const s = store.create({ cwd: path.join(tmp, 'gone') });
  s.cwd = path.join(tmp, 'gone-for-good');
  assert.throws(() => runner.send(s.id, 'plain hi'), /folder no longer exists/);
});

test('deleting a fork keeps images the original still shows', () => {
  const uploads = require('../lib/uploads');
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';
  const [im] = uploads.saveAll([{ data: PNG }]);
  const a = store.create({ cwd: tmp });
  const b = store.create({ cwd: tmp });
  a.transcript.push({ kind: 'user', text: 'x', images: [im] });
  b.transcript.push({ kind: 'user', text: 'x', images: [{ ...im }] });
  store.remove(b.id);
  assert.ok(uploads.file(im.id), 'still there for the original');
  store.remove(a.id);
  assert.strictEqual(uploads.file(im.id), null);
});

test('terminal: background jobs do not hang it, and multibyte output survives chunking', async () => {
  const dir = path.join(tmp, 'term2');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  const ended = () => new Promise((res) => terminal.onEvent((e) => e.id === s.id && e.running === false && res()));
  let done = ended();
  terminal.run(s, 'sleep 30 & echo started');
  await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error('stuck running')), 4000))]);
  assert.match(terminal.state(s).buffer, /started/);
  terminal.clear(s);
  done = ended();
  terminal.run(s, `node -e "process.stdout.write('é'.repeat(100000))"`);
  await done;
  const out = terminal.state(s).buffer;
  assert.ok(!out.includes('�'), 'no broken characters');
  assert.strictEqual((out.slice(out.indexOf('\n') + 1).match(/é/g) || []).length, 100000); // after the echoed command
  terminal.close(s.id);
});

test('file viewer treats names literally', async () => {
  const dir = path.join(tmp, 'literal');
  const g = repo(dir);
  fs.writeFileSync(path.join(dir, '[a].js'), 'x\n');
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n');
  g('add', '.');
  g('commit', '-qm', 'two');
  fs.writeFileSync(path.join(dir, 'a.js'), 'y\n');
  const s = store.create({ cwd: dir });
  assert.strictEqual((await files.read(s, '[a].js')).status, null, 'unchanged, though a.js matches the glob');
});

test.after(() => {
  runner.stopAll();
  terminal.closeAll();
});
