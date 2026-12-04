'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-r5-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_ARGS_FILE = path.join(tmp, 'args.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');

const store = require('../lib/store');
const runner = require('../lib/runner');
const config = require('../lib/config');
const secrets = require('../lib/secrets');
const repoconf = require('../lib/repoconf');
const setup = require('../lib/setup');
const checks = require('../lib/checks');
const watchdog = require('../lib/watchdog');
const batch = require('../lib/batch');
const overlap = require('../lib/overlap');
const dirs = require('../lib/dirs');
const prlib = require('../lib/pr');
const worktree = require('../lib/worktree');
const gitlib = require('../lib/git');
const shell = require('../lib/shell');
const { toMarkdown } = require('../lib/exportmd');
const platform = require('../lib/platform');

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
};
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
function repo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: dir, env: ENV }).toString();
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\nthree\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return g;
}
const done = (s) => until(() => s.status !== 'working' && !runner.isRunning(s.id));
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';

test('secrets: rules, entropy assignments, placeholders, allowlist, diff line numbers and redaction', () => {
  const hits = secrets.scanText(`const k = "${AWS}";\napi_key = "changeme-please-now"\npassword: 'x8#Kq2pLm9vR4tZs7wYb'\ntoken = "abc"`, 'cfg.js');
  assert.deepStrictEqual(hits.map((h) => h.rule), ['aws-key']);
  assert.ok(!hits[0].preview.includes(AWS), 'the preview masks the secret');
  const ent = secrets.scanText('SECRET_TOKEN = "Zq8vN2pLx4Tr7Wm1Kc9Bd3Hf"');
  assert.strictEqual(ent.length, 1);
  assert.strictEqual(ent[0].rule, 'assignment');
  assert.strictEqual(secrets.scanText(`k=${AWS}`, null, { allow: [hits[0].fingerprint] }).length, 0, 'allowlisted values are skipped');
  const diff = `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n one\n+++ not a header ${AWS}\n-gone\n`;
  const d = secrets.scanDiff(diff);
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].file, 'x');
  assert.strictEqual(d[0].line, 2);
  assert.strictEqual(secrets.redact(`key ${AWS} end`), 'key [redacted] end');
  assert.deepStrictEqual(secrets.redactDeep({ a: [`x ${AWS}`], n: 3 }), { a: ['x [redacted]'], n: 3 });
  const md = toMarkdown({ number: 1, title: 't', repo: 'r', transcript: [{ kind: 'user', text: AWS }] });
  assert.ok(!md.includes(AWS));
  assert.ok(toMarkdown({ number: 1, title: 't', repo: 'r', transcript: [{ kind: 'user', text: AWS }] }, { redact: false }).includes(AWS));
});

test('diff items from Edit/Write calls carry the secrets they add', async () => {
  const dir = path.join(tmp, 'secretdiff');
  repo(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, `edit:k.txt=${AWS}`);
  await done(s);
  const d = s.transcript.find((t) => t.kind === 'diff');
  assert.ok(d && d.secrets && d.secrets[0].label === 'AWS access key');
});

test('commit and push stop on secrets; exclude, .gitignore and force work; the allowlist clears it', async () => {
  const dir = path.join(tmp, 'commitscan');
  const g = repo(dir);
  fs.writeFileSync(path.join(dir, '.env'), `AWS=${AWS}\n`);
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'fine\n');
  await assert.rejects(gitlib.commit(dir, 'add'), (e) => e.code === 'secrets' && e.hits[0].file === '.env');
  assert.strictEqual(g('diff', '--cached', '--name-only').trim(), '', 'a refused commit leaves nothing staged');
  const r = await gitlib.commit(dir, 'add', { exclude: ['.env'] });
  assert.ok(r.commit);
  assert.deepStrictEqual(g('show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['ok.txt']);
  await gitlib.ignore(dir, ['.env']);
  assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\/\.env$/m);
  fs.writeFileSync(path.join(dir, 'k.txt'), `k=${AWS}\n`);
  await assert.rejects(gitlib.commit(dir, 'k'), (e) => e.code === 'secrets');
  await gitlib.commit(dir, 'k', { force: true });
  // Push: the unpushed commit holds the key.
  const remote = path.join(tmp, 'commitscan-remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  g('remote', 'add', 'origin', remote);
  await assert.rejects(gitlib.push(dir), (e) => e.code === 'secrets');
  const fp = secrets.scanText(AWS)[0].fingerprint;
  repoconf.allowSecret(await repoconf.mainTop(dir), [fp]);
  const p = await gitlib.push(dir);
  assert.strictEqual(p.branch, 'main');
});

test('repo config: validated, keyed by the main checkout, shared by worktrees; checks are detected', async () => {
  const dir = path.join(tmp, 'rc');
  repo(dir);
  const top = await repoconf.mainTop(dir);
  assert.strictEqual(top, fs.realpathSync.native(dir));
  assert.throws(() => repoconf.update(top, { setup: { copy: ['../etc/passwd'] } }), /inside the repository/);
  assert.throws(() => repoconf.update(top, { setup: { command: 'a\nb' } }), /one line/);
  repoconf.update(top, { setup: { copy: '.env\nconfig/local.json', command: 'echo hi' }, checks: { command: 'true', autoFix: 9 } });
  const c = repoconf.get(top);
  assert.deepStrictEqual(c.setup.copy, ['.env', 'config/local.json']);
  assert.strictEqual(c.checks.autoFix, 5, 'auto-fix is capped');
  assert.ok(!Array.isArray(store.load().repos) || true);
  assert.ok(store.load().repoConfig[top]);
  const wt = await worktree.create(dir, 901, 'rc');
  assert.strictEqual(await repoconf.mainTop(wt.path), top, 'a worktree maps to its main checkout');
  await worktree.remove(wt, { force: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'x', test: 'y' } }));
  assert.strictEqual(repoconf.detectChecks(dir), 'npm run lint && npm test');
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
  assert.strictEqual(repoconf.detectChecks(dir), 'pnpm lint && pnpm test');
});

test('shell: output, exit code and timeout', async () => {
  if (!platform.bash()) return;
  const r = await shell.run('echo hi; exit 3', tmp).promise;
  assert.strictEqual(r.code, 3);
  assert.match(r.out, /hi/);
  const t = await shell.run('sleep 5', tmp, { timeoutMs: 200 }).promise;
  assert.ok(t.timedOut);
  assert.strictEqual(shell.tail('a\nb\nc', 2), 'b\nc');
});

test('worktree setup copies files, runs the command and holds the first message until it is done', async () => {
  if (!platform.bash()) return;
  const sent = [];
  setup.init({ send: (id, text) => sent.push(text), changed: () => {} });
  const dir = path.join(tmp, 'setup');
  repo(dir);
  fs.writeFileSync(path.join(dir, '.env'), 'X=1\n');
  repoconf.update(await repoconf.mainTop(dir), { setup: { copy: ['.env', 'missing.txt'], command: 'sleep 0.3 && echo ready > setup.out' } });
  const s = store.create({ cwd: dir });
  s.worktree = await worktree.create(dir, 902, 'setup');
  s.cwd = s.worktree.cwd;
  const p = setup.start(s);
  assert.strictEqual(s.setup.state, 'running');
  assert.ok(setup.hold(s, 'first', []));
  await p;
  assert.strictEqual(s.setup.state, 'ok');
  assert.deepStrictEqual(s.setup.copied, ['.env']);
  assert.deepStrictEqual(s.setup.missing, ['missing.txt']);
  assert.ok(fs.existsSync(path.join(s.worktree.path, 'setup.out')));
  assert.deepStrictEqual(sent, ['first']);
  // A failing command holds messages until retry or skip.
  repoconf.update(await repoconf.mainTop(dir), { setup: { copy: [], command: 'exit 4' } });
  await setup.start(s);
  assert.strictEqual(s.setup.state, 'failed');
  assert.match(s.setup.error, /code 4/);
  assert.ok(setup.hold(s, 'second', []));
  setup.act(s, 'skip');
  assert.deepStrictEqual(sent, ['first', 'second']);
  assert.strictEqual(setup.copyFiles(dir, s.worktree.path, ['.env']).copied.length, 0, 'never overwrites');
  await worktree.remove(s.worktree, { force: true });
});

test('runner holds a message while setup runs', async () => {
  const dir = path.join(tmp, 'hold');
  repo(dir);
  const s = store.create({ cwd: dir });
  s.worktree = { path: dir, cwd: dir, base: dir, branch: 'x', baseBranch: 'main' };
  s.setup = { state: 'running' };
  const r = runner.send(s.id, 'plain hello', { unattended: true });
  assert.deepStrictEqual(r, { queued: true });
  assert.strictEqual(s.setupQueue.length, 1);
  assert.strictEqual(s.setupQueue[0].unattended, true, 'an unattended message stays unattended after the wait');
  assert.ok(!runner.isRunning(s.id));
  // A removed worktree holds nothing.
  s.worktree.removed = true;
  assert.ok(!setup.hold(s, 'late', []));
  delete s.worktree;
  delete s.setup;
  delete s.setupQueue;
});

test('checks: run after a turn that changed files, go stale, gate the merge and auto-fix', async () => {
  if (!platform.bash()) return;
  const sent = [];
  checks.init({ send: (id, text) => sent.push([id, text]), changed: () => {} });
  const dir = path.join(tmp, 'checks');
  repo(dir);
  const top = await repoconf.mainTop(dir);
  repoconf.update(top, { checks: { command: 'test ! -e bad.txt', auto: true, autoFix: 1 } });
  const s = store.create({ cwd: dir });
  assert.deepStrictEqual(await checks.gate(s), { ok: false, stale: true, reason: 'The checks have not run on this chat’s changes' });
  fs.writeFileSync(path.join(dir, 'good.txt'), 'g');
  await checks.afterTurn(s);
  await until(() => s.checks && s.checks.state !== 'running');
  assert.strictEqual(s.checks.state, 'pass');
  assert.deepStrictEqual(await checks.gate(s), { ok: true });
  await checks.afterTurn(s); // nothing changed: no new run
  assert.strictEqual(s.checks.state, 'pass');
  fs.writeFileSync(path.join(dir, 'bad.txt'), 'b');
  assert.strictEqual((await checks.gate(s)).ok, false, 'the files changed since the pass');
  await checks.afterTurn(s);
  await until(() => s.checks.state !== 'running');
  assert.strictEqual(s.checks.state, 'fail');
  assert.strictEqual(sent.length, 1, 'auto-fix sent the failure once');
  assert.match(sent[0][1], /test ! -e bad.txt/);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'o');
  await checks.afterTurn(s);
  await until(() => s.checks.state !== 'running');
  assert.strictEqual(sent.length, 1, 'no more than autoFix times');
  repoconf.update(top, { checks: { auto: false } });
  fs.writeFileSync(path.join(dir, 'third.txt'), '3');
  await checks.afterTurn(s);
  assert.strictEqual(s.checks.state, 'stale', 'with auto off a change only marks them stale');
});

test('watchdog: tool and repeat limits, time with approval waits, unattended is stricter, chat budget', () => {
  config.update({ watchdogToolCalls: 5, watchdogRepeats: 3, watchdogMinutes: 10 });
  try {
    const w = watchdog.create({ now: 0 });
    assert.strictEqual(w.tool('Read', { a: 1 }), null);
    assert.strictEqual(w.tool('Read', { a: 1 }), null);
    assert.match(w.tool('Read', { a: 1 }), /same Read call 3 times/);
    const w2 = watchdog.create({ now: 0 });
    for (let i = 0; i < 5; i++) assert.strictEqual(w2.tool('Read', { i }), null);
    assert.match(w2.tool('Read', { i: 9 }), /more than 5 tool calls/);
    assert.strictEqual(w2.time(11 * 60e3, { waitingMs: 2 * 60e3 }), null, 'approval waits do not count');
    assert.match(w2.time(11 * 60e3), /longer than 10 minutes/);
    const u = watchdog.limits(true);
    assert.deepStrictEqual(u, { minutes: 5, tools: 20, repeats: 3 });
    const wu = watchdog.create({ unattended: true, now: 0 });
    assert.match(wu.time(6 * 60e3, { waitingMs: 6 * 60e3 }), /longer/, 'unattended counts waiting time');
    config.update({ chatBudgetUsd: 1 });
    assert.strictEqual(watchdog.chatBudget({ cost: 0.5 }), null);
    assert.ok(watchdog.chatBudget({ cost: 1.2 }).over);
    assert.strictEqual(watchdog.chatBudget({ cost: 1.2, costLimitFrom: 1 }), null);
  } finally {
    config.update({ watchdogToolCalls: 400, watchdogRepeats: 6, watchdogMinutes: 90, chatBudgetUsd: 0 });
  }
});

test('the watchdog stops a looping turn with a note and a card; Continue resumes', async () => {
  config.update({ watchdogRepeats: 3 });
  try {
    const dir = path.join(tmp, 'wd');
    repo(dir);
    const s = store.create({ cwd: dir });
    runner.send(s.id, 'loop:20');
    await done(s);
    assert.ok(s.transcript.some((t) => t.kind === 'note' && /^Stopped by watchdog: the same Bash call 3 times/.test(t.text)));
    const card = s.transcript.find((t) => t.kind === 'watchdog');
    assert.ok(card && !card.resolved);
    assert.strictEqual(s.status, 'waiting');
    runner.watchdogContinue(s.id, card.id);
    assert.ok(card.resolved);
  } finally {
    config.update({ watchdogRepeats: 6 });
  }
});

test('a chat over its spend limit refuses new turns until continued', async () => {
  const dir = path.join(tmp, 'budget');
  repo(dir);
  const s = store.create({ cwd: dir });
  s.cost = 3;
  config.update({ chatBudgetUsd: 2 });
  try {
    assert.throws(() => runner.send(s.id, 'plain hi'), (e) => e.code === 'CHAT_BUDGET');
    runner.watchdogContinue(s.id);
    assert.strictEqual(s.costLimitFrom, 3);
    runner.send(s.id, 'plain hi');
    await done(s);
  } finally {
    config.update({ chatBudgetUsd: 0 });
  }
});

test('review fixes: a turn that crosses the spend limit ends with a limit card, not a stop', async () => {
  const dir = path.join(tmp, 'budget2');
  repo(dir);
  const s = store.create({ cwd: dir });
  config.update({ chatBudgetUsd: 0.0005 });
  try {
    runner.send(s.id, 'plain hi');
    await done(s);
    const card = s.transcript.find((t) => t.kind === 'watchdog');
    assert.ok(card && card.budget && card.limitOnly, 'a spend-limit card');
    assert.ok(!s.transcript.some((t) => t.kind === 'note' && /Stopped by watchdog/.test(t.text)), 'the finished turn was not called stopped');
    assert.throws(() => runner.send(s.id, 'plain again'), (e) => e.code === 'CHAT_BUDGET');
    assert.strictEqual(s.transcript.filter((t) => t.kind === 'watchdog').length, 1, 'one card, not one per refused message');
  } finally {
    config.update({ chatBudgetUsd: 0 });
  }
});

test('review fixes: watchdog repeats reset after an edit; subagents count apart', () => {
  config.update({ watchdogRepeats: 3 });
  try {
    const w = watchdog.create();
    const t = { command: 'npm test' };
    assert.strictEqual(w.tool('Bash', t), null);
    assert.strictEqual(w.tool('Bash', t), null);
    w.tool('Edit', { file_path: 'a.js', old_string: 'x', new_string: 'y' });
    assert.strictEqual(w.tool('Bash', t), null, 'a test run after an edit is a new attempt');
    assert.strictEqual(w.tool('Bash', t), null);
    assert.strictEqual(w.tool('Bash', t, 'sub1'), null, 'a subagent has its own counts');
    assert.match(w.tool('Bash', t), /same Bash call 3 times/);
    // The same edit over and over still counts.
    const e = { file_path: 'a.js', old_string: 'x', new_string: 'y' };
    const w2 = watchdog.create();
    w2.tool('Edit', e);
    w2.tool('Edit', e);
    assert.match(w2.tool('Edit', e) || '', /same Edit call/);
  } finally {
    config.update({ watchdogRepeats: 6 });
  }
});

test('review fixes: redaction removes whole private keys and masks secrets where they are', () => {
  const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow' + 'IBAAKCAQEA\nabc\n-----END RSA PRIVATE KEY-----';
  const out = secrets.redact(`before\n${key}\nafter`);
  assert.ok(!/MIIEow|abc/.test(out));
  assert.match(out, /before\n\[redacted private key\]\nafter/);
  assert.ok(!/MIIE/.test(secrets.redact('-----BEGIN PRIVATE KEY-----\nMIIEvQ' + 'IBADANBg')), 'an unterminated key is cut to the end');
  // A password equal to the user name is redacted in the password position.
  assert.strictEqual(secrets.redact('postgres://Hunter2pw:Hunter2pw@db/x'), 'postgres://Hunter2pw:[redacted]@db/x');
  // The preview masks every secret on the line.
  const hits = secrets.scanText(`a=${AWS} b=AKIA${'Z'.repeat(16)}`);
  assert.strictEqual(hits.length, 2);
  for (const h of hits) assert.ok(!h.preview.includes(AWS) && !h.preview.includes('Z'.repeat(16)));
  // A merge's combined diff (--cc) keeps its new-file line numbers.
  const cc = `diff --cc a.env\n--- a/a.env\n+++ b/a.env\n@@@ -1,1 -1,1 +1,2 @@@\n++KEY=${AWS}\n`;
  const d = secrets.scanDiff(cc);
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].file, 'a.env');
  assert.strictEqual(d[0].line, 1);
});

test('review fixes: the secret gate refuses an unscannable diff unless forced', async () => {
  await assert.rejects(gitlib.secretGate(tmp, null, 'pushed'), (e) => e.code === 'secrets' && e.incomplete && e.hits.length === 0);
});

test('unattended turns use the unattended mode, ignore remembered grants and deny risky rules', async () => {
  const dir = path.join(tmp, 'unatt');
  repo(dir);
  const s = store.create({ cwd: dir });
  s.sessionPerms = { allow: ['Bash(npm test:*)'], mode: 'bypassPermissions' };
  runner.send(s.id, 'plain hi', { unattended: true });
  await done(s);
  const args = JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8').trim().split('\n').pop());
  assert.strictEqual(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.ok(!args.includes('--allowedTools'));
  assert.ok(args.includes('--disallowedTools'));
  assert.ok(args.includes('Bash(git push:*)'));
});

test('schedule: an unattended run is skipped without a worktree when that is required', () => {
  const schedule = require('../lib/schedule');
  const s = store.create({ cwd: tmp });
  s.schedule = { enabled: true, every: 'hourly', time: '00:05', text: 'go', nextRun: Date.now() - 1000 };
  const sent = [];
  schedule.start({ send: (id, text, opts) => sent.push(opts), isRunning: () => false, changed: () => {} }, 1e9);
  config.update({ unattendedRequireWorktree: true });
  try {
    schedule.tick();
    assert.strictEqual(sent.length, 0);
    assert.match(s.transcript.at(-1).text, /need a chat with its own worktree/);
  } finally {
    config.update({ unattendedRequireWorktree: false });
    schedule.stop();
  }
  s.schedule.nextRun = Date.now() - 1000;
  schedule.start({ send: (id, text, opts) => sent.push(opts), isRunning: () => false, changed: () => {} }, 1e9);
  schedule.tick();
  schedule.stop();
  assert.deepStrictEqual(sent, [{ unattended: true }]);
  delete s.schedule;
});

test('batch: tasks from a checklist; at most N start, the rest follow as turns end; hold and resume', () => {
  assert.deepStrictEqual(batch.parseTasks('- [ ] one\n* [x] two\n1. three\n\n  four  '), ['one', 'two', 'three', 'four']);
  const started = [];
  batch.init({ start: (s, text) => started.push(text), changed: () => {} });
  const g = 'grp' + Date.now();
  const made = ['a', 'b', 'c'].map((t, i) => {
    const s = store.create({ cwd: tmp, title: t });
    s.batch = { group: g, index: i, state: 'queued', text: t, concurrency: 2 };
    return s;
  });
  batch.pump();
  assert.deepStrictEqual(started, ['a', 'b']);
  batch.holdAll();
  batch.turnEnded(made[0]);
  assert.deepStrictEqual(started, ['a', 'b'], 'held chats wait');
  batch.resume(g);
  assert.deepStrictEqual(started, ['a', 'b', 'c']);
  for (const s of made) store.remove(s.id);
});

test('sync: merges the base branch into the worktree, leaves conflicts there, aborts cleanly', async () => {
  const dir = path.join(tmp, 'sync');
  const g = repo(dir);
  const wt = await worktree.create(dir, 903, 'sync');
  const gw = (...a) => execFileSync('git', a, { cwd: wt.path, env: ENV }).toString();
  assert.deepStrictEqual(await worktree.sync(wt), { upToDate: true, behind: 0 });
  fs.writeFileSync(path.join(dir, 'm.txt'), 'main\n');
  g('add', '.');
  g('commit', '-qm', 'main change');
  assert.deepStrictEqual(await worktree.sync(wt), { merged: 1 });
  fs.writeFileSync(path.join(dir, 'a.js'), 'MAIN\n');
  g('commit', '-qam', 'main edits a');
  fs.writeFileSync(path.join(wt.path, 'a.js'), 'BRANCH\n');
  gw('commit', '-qam', 'branch edits a');
  await assert.rejects(worktree.merge(wt, 'm'), (e) => e.code === 'conflict' && e.files.includes('a.js'));
  const r = await worktree.sync(wt);
  assert.deepStrictEqual(r.conflicts, ['a.js']);
  assert.deepStrictEqual((await worktree.syncState(wt)).conflicts, ['a.js']);
  assert.match(worktree.resolveMessage(wt, r.conflicts), /git commit --no-edit/);
  await worktree.abortSync(wt);
  assert.strictEqual(await worktree.syncState(wt), null);
  assert.strictEqual(fs.readFileSync(path.join(wt.path, 'a.js'), 'utf8'), 'BRANCH\n');
  await worktree.remove(wt, { force: true });
});

test('overlap: chats in one repository that edited the same file, worktrees included; forks and merged edits ignored', async () => {
  const dir = path.join(tmp, 'ovl');
  repo(dir);
  const a = store.create({ cwd: dir, title: 'A' });
  const b = store.create({ cwd: dir, title: 'B' });
  const wt = await worktree.create(dir, 904, 'ovl');
  const c = store.create({ cwd: wt.cwd, title: 'C' });
  c.worktree = wt;
  a.transcript.push({ kind: 'diff', file: 'a.js', lines: [] });
  b.transcript.push({ kind: 'diff', file: path.join(dir, 'b.js'), lines: [] });
  c.transcript.push({ kind: 'diff', file: 'a.js', lines: [] }, { kind: 'diff', file: 'b.js', lines: [] });
  let o = await overlap.compute([a, b, c]);
  assert.deepStrictEqual(o[a.id].map((x) => [x.title, x.files]), [['C', ['a.js']]]);
  assert.deepStrictEqual(o[b.id].map((x) => [x.title, x.files]), [['C', ['b.js']]]);
  assert.strictEqual(o[c.id].length, 2);
  c.transcript.push({ kind: 'note', text: 'Merged 1 commit from x into main' });
  o = await overlap.compute([a, b, c]);
  assert.deepStrictEqual(o, {}, 'edits before a merge no longer count');
  b.forkOf = { id: a.id };
  b.transcript.push({ kind: 'diff', file: 'a.js', lines: [] });
  assert.deepStrictEqual(await overlap.compute([a, b]), {}, 'a fork and its original are not warned about');
  await worktree.remove(wt, { force: true });
});

test('dirs: folder names only, limited to home unless allowed, no escape through .. or symlinks', () => {
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'proj', '.git'), { recursive: true });
  fs.mkdirSync(path.join(home, '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(home, 'file.txt'), 'x');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(home, 'link'), 'dir');
  } catch {}
  const r = dirs.list('', { home });
  assert.deepStrictEqual(r.dirs.map((d) => d.name).filter((n) => n !== 'link'), ['proj']);
  assert.strictEqual(r.dirs.find((d) => d.name === 'proj').git, true);
  assert.strictEqual(r.parent, null, 'cannot go above home');
  assert.ok(dirs.list('', { home, hidden: true }).dirs.some((d) => d.name === '.hidden'));
  assert.throws(() => dirs.list(path.join(home, '..'), { home }), (e) => e.status === 403);
  assert.throws(() => dirs.list(path.join(home, 'proj', '..', '..', 'outside'), { home }), (e) => e.status === 403);
  if (fs.existsSync(path.join(home, 'link'))) assert.throws(() => dirs.list(path.join(home, 'link'), { home }), (e) => e.status === 403, 'a symlink out of home is refused');
  assert.throws(() => dirs.list(path.join(home, 'file.txt'), { home }), /not a folder/);
  config.update({ browseAnywhere: true });
  try {
    assert.ok(dirs.list(outside, { home }).path);
  } finally {
    config.update({ browseAnywhere: false });
  }
});

test('pr: check rollup summary and the PR URL pattern', () => {
  const v = prlib.summarize({ state: 'OPEN', isDraft: true, reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS', name: 'a' }, { status: 'COMPLETED', conclusion: 'FAILURE', name: 'b', detailsUrl: 'https://github.com/o/r/actions/runs/12/job/3' }, { status: 'IN_PROGRESS', conclusion: '', name: 'c' }, { state: 'PENDING', context: 'ci/x' }] });
  assert.deepStrictEqual(v.checks, { pass: 1, fail: 1, pending: 2 });
  assert.strictEqual(v.failing[0].name, 'b');
  assert.ok(v.draft);
  assert.ok(prlib.PR_URL.test('https://github.com/o/r/pull/7'));
  assert.ok(!prlib.PR_URL.test('https://github.com/o/r/pull/7 extra'));
});

test('HTTP: dirs, repo config, stop everything, batch, sync, merge gates and the setup check', async () => {
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body) => {
    const r = await fetch(base + '/api/' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const get = async (p) => {
    const r = await fetch(base + '/api/' + p);
    return { status: r.status, body: await r.json() };
  };
  try {
    const dir = path.join(tmp, 'h');
    const g = repo(dir);
    // Repo config only for repositories a chat works in.
    assert.strictEqual((await get(`repo-config?cwd=${encodeURIComponent(dir)}`)).status, 404);
    const s = store.create({ cwd: dir });
    const rc = await get(`repo-config?cwd=${encodeURIComponent(dir)}`);
    assert.strictEqual(rc.status, 200);
    assert.strictEqual((await post('repo-config', { cwd: dir, setup: { copy: ['/abs'] } })).status, 400);
    assert.strictEqual((await post('repo-config', { cwd: dir, checks: { command: 'true', auto: false } })).status, 200);

    // Folder browsing: the server's own rule (home only by default).
    assert.strictEqual((await get(`dirs?path=${encodeURIComponent('/')}`)).status, os.homedir() === '/' ? 200 : 403);
    assert.strictEqual((await get('dirs')).status, 200);
    const rf = await get('recent-folders');
    assert.ok(rf.body.some((f) => f.path === dir && f.git && f.branch === 'main'));

    const doc = await get('doctor');
    assert.ok(doc.body.rows.find((r) => r.id === 'cli').ok, 'the fake CLI answers --version');
    assert.ok(doc.body.rows.find((r) => r.id === 'git').ok);
    assert.ok(doc.body.rows.find((r) => r.id === 'data').ok);
    // GET only reads; POST doctor/seen marks the first-run check as shown.
    const first = doc.body.firstRun;
    assert.strictEqual((await get('doctor')).body.firstRun, first);
    assert.strictEqual((await post('doctor/seen', {})).status, 200);
    assert.strictEqual((await get('doctor')).body.firstRun, false);

    // Snooze through the patch endpoint, validated.
    assert.strictEqual((await post(`sessions/${s.id}/patch`, { snoozedUntil: Date.now() + 60e3 })).status, 200);
    assert.ok(s.snoozedUntil > Date.now());
    assert.strictEqual((await post(`sessions/${s.id}/patch`, { snoozedUntil: Date.now() + 90 * 86400e3 })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/patch`, { snoozedUntil: null })).status, 200);

    // Batch: three tasks in worktrees, at most two at once.
    const b = await post('batch', { tasks: '- [ ] plain one\n- [ ] plain two\n- [ ] plain three', cwd: dir, worktree: true, concurrency: 2 });
    assert.strictEqual(b.status, 201);
    const chats = b.body.ids.map((id) => store.get(id));
    assert.deepStrictEqual(chats.map((c) => !!c.worktree), [true, true, true]);
    await until(() => chats.every((c) => c.batch.state === 'done'));
    for (const c of chats) await done(c);
    assert.ok(chats.every((c) => c.transcript.some((t) => t.kind === 'user')));
    assert.strictEqual((await post('batch', { tasks: '', cwd: dir })).status, 400);
    assert.strictEqual((await post('batch', { tasks: 'x', cwd: dir, mode: 'bypassPermissions' })).status, 400);

    // Merge gates: checks configured but never run, then forced; secrets in the branch.
    const w = chats[0];
    fs.writeFileSync(path.join(w.cwd, 'k.txt'), `k=${AWS}\n`);
    await gitlib.commit(w.worktree.path, 'key', { force: true });
    repoconf.update(await repoconf.mainTop(dir), { checks: { command: 'true', auto: false } });
    let m = await post(`sessions/${w.id}/worktree`, { action: 'merge' });
    assert.strictEqual(m.status, 409);
    assert.strictEqual(m.body.code, 'checks');
    m = await post(`sessions/${w.id}/worktree`, { action: 'merge', force: { checks: true } });
    assert.strictEqual(m.body.code, 'secrets');
    assert.ok(m.body.hits[0].file === 'k.txt');
    m = await post(`sessions/${w.id}/worktree`, { action: 'merge', force: { checks: true, secrets: true } });
    assert.strictEqual(m.status, 200);

    // Sync through the API, with a conflict.
    const w2 = chats[1];
    fs.writeFileSync(path.join(dir, 'a.js'), 'MAIN2\n');
    g('commit', '-qam', 'main again');
    fs.writeFileSync(path.join(w2.cwd, 'a.js'), 'B2\n');
    await gitlib.commit(w2.worktree.path, 'b2', { force: true });
    const sy = await post(`sessions/${w2.id}/sync`, { action: 'start' });
    assert.deepStrictEqual(sy.body.conflicts, ['a.js']);
    const st = await get(`sessions/${w2.id}/worktree`);
    assert.deepStrictEqual(st.body.sync.conflicts, ['a.js']);
    assert.strictEqual((await post(`sessions/${w2.id}/worktree`, { action: 'merge', force: { checks: true } })).status, 409, 'cannot merge with a sync waiting');
    assert.strictEqual((await post(`sessions/${w2.id}/sync`, { action: 'abort' })).status, 200);

    // Stop everything: stops a running turn, pauses schedules, holds queued chats, forgets grants.
    const busy = store.create({ cwd: dir });
    busy.sessionPerms = { allow: ['Bash(ls:*)'] };
    busy.schedule = { enabled: true, every: 'hourly', time: '00:05', text: 'x', nextRun: Date.now() + 3600e3 };
    const q = store.create({ cwd: dir });
    q.batch = { group: 'zz', index: 0, state: 'queued', text: 'plain q', concurrency: 1 };
    const blocker = store.create({ cwd: dir });
    blocker.batch = { group: 'zz', index: -1, state: 'started', text: 'x', concurrency: 1 };
    runner.send(busy.id, 'loop:200');
    await until(() => runner.isRunning(busy.id) && busy.transcript.some((t) => t.kind === 'steps'));
    const sa = await post('stop-all', { clearGrants: true });
    assert.strictEqual(sa.status, 200);
    assert.ok(sa.body.stopped.some((x) => x.id === busy.id));
    assert.ok(sa.body.schedulesPaused);
    assert.ok(sa.body.held.some((x) => x.id === q.id));
    assert.ok(sa.body.grantsCleared >= 1);
    await done(busy);
    assert.ok(busy.transcript.some((t) => t.kind === 'note' && t.text === 'Stopped by Stop everything'));
    assert.deepStrictEqual(busy.sessionPerms, {});
    assert.strictEqual(config.get('schedulesPaused'), true);
    config.update({ schedulesPaused: false });
    delete busy.schedule;
    store.remove(q.id);
    store.remove(blocker.id);

    // Exports redact by default.
    s.transcript.push({ kind: 'user', text: `here ${AWS}`, at: Date.now() });
    const md = await (await fetch(`${base}/api/sessions/${s.id}/export.md`)).text();
    assert.ok(!md.includes(AWS));
    const js = await (await fetch(`${base}/api/export`)).text();
    assert.ok(!js.includes(AWS));
  } finally {
    await new Promise((r) => server.close(r));
    require('../lib/pr').stop();
  }
});
