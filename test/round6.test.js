'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-r6-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_ARGS_FILE = path.join(tmp, 'args.jsonl');
process.env.FAKE_GH_LOG = path.join(tmp, 'gh.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');
const WIN = process.platform === 'win32';
// The fake gh is a script with a shebang, which Windows cannot run by name.
if (!WIN) process.env.PATH = `${path.join(__dirname, 'fixtures', 'bin')}${path.delimiter}${process.env.PATH}`;
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const store = require('../lib/store');
const runner = require('../lib/runner');
const config = require('../lib/config');
const repoconf = require('../lib/repoconf');
const verify = require('../lib/verify');
const protect = require('../lib/protect');
const alerts = require('../lib/alerts');
const followups = require('../lib/followups');
const digest = require('../lib/digest');
const handoff = require('../lib/handoff');
const review = require('../lib/review');
const prlib = require('../lib/pr');
const issues = require('../lib/issues');
const wrapup = require('../lib/wrapup');
const worktree = require('../lib/worktree');
const gitlib = require('../lib/git');
// The server module wires the hooks (follow-ups after each turn, review notes to Claude).
const { server } = require('../server');

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out');
};
function repo(dir, files = { 'a.js': 'one\ntwo\nthree\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: dir }).toString();
  g('init', '-q', '-b', 'main');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  g('add', '.');
  g('commit', '-qm', 'init');
  return g;
}
const done = (s) => until(() => s.status !== 'working' && !runner.isRunning(s.id));
const argsLog = () => (fs.existsSync(process.env.FAKE_ARGS_FILE) ? fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';

/* ---------- claim receipts ---------- */
test('verify: claims, hedges, and what the turn ran', () => {
  assert.deepStrictEqual(verify.claimsIn('Done. All tests pass.').map((c) => c.kind), ['tests']);
  assert.deepStrictEqual(verify.claimsIn('The build succeeded and lint passes.').map((c) => c.kind).sort(), ['build', 'lint']);
  assert.strictEqual(verify.claimsIn('The tests should pass once you install it.').length, 0, 'hedged');
  assert.strictEqual(verify.claimsIn("I couldn't check that the tests pass.").length, 0, 'negated');
  assert.strictEqual(verify.claimsIn('I changed the parser.').length, 0);

  const run = (command, output, error = false) => ({ type: 'run', command, output, error, done: true });
  const j = (events, opts) => verify.judge('All tests pass.', events, opts)[0];
  assert.strictEqual(j([run('npm test', '# pass 3\n# fail 0')]).state, 'verified');
  assert.strictEqual(j([run('npm test', 'FAIL a.test.js\n1 failed')]).state, 'contradicted', 'output says it failed');
  assert.strictEqual(j([run('npm test', 'ok', true)]).state, 'contradicted', 'the tool flagged an error');
  assert.strictEqual(j([run('npm test', 'ok'), { type: 'edit', file: 'x.js' }]).state, 'stale');
  assert.strictEqual(j([run('ls', 'ok')]).state, 'none');
  assert.strictEqual(j([run('./check.sh', 'ok')], { checksCommand: './check.sh' }).state, 'verified', 'the repo checks command counts');
  assert.strictEqual(j([run('npm test', 'Tests: 4 passed, 0 failed')]).state, 'verified', '"0 failed" is a pass');
  // The recorder pairs tool calls with their results.
  const r = verify.recorder();
  r.tool('Bash', { command: 'pytest -q' }, 't1');
  r.tool('Edit', { file_path: '/x/a.py' }, 't2');
  r.result('t1', { error: false, text: '3 passed' });
  assert.deepStrictEqual(r.events.map((e) => e.type), ['run', 'edit']);
  assert.strictEqual(r.events[0].done, true);
});

test('a turn that says the tests pass gets a receipt on its reply', async () => {
  const dir = path.join(tmp, 'claims');
  repo(dir);
  const s = store.create({ cwd: dir });
  for (const [k, state] of [['pass', 'verified'], ['fail', 'contradicted'], ['none', 'none'], ['stale', 'stale']]) {
    runner.send(s.id, `claim:${k}`);
    await done(s);
    const reply = [...s.transcript].reverse().find((t) => t.kind === 'assistant');
    assert.ok(reply.claims && reply.claims.length, `claim:${k} has a claim`);
    assert.strictEqual(reply.claims[0].state, state, `claim:${k}`);
  }
});

/* ---------- protected paths ---------- */
test('protect: gitignore-style patterns, absolute rules, ask or deny per turn', () => {
  const m = (files, pats) => protect.matching(files, pats).map((h) => h.file);
  assert.deepStrictEqual(m(['.github/workflows/ci.yml', 'src/.github/x', 'a.js'], ['.github/workflows/**']), ['.github/workflows/ci.yml']);
  assert.deepStrictEqual(m(['CLAUDE.md', 'docs/CLAUDE.md', 'CLAUDE.mdx'], ['CLAUDE.md']), ['CLAUDE.md', 'docs/CLAUDE.md'], 'no slash: any depth');
  assert.deepStrictEqual(m(['db/migrations/1.sql', 'migrations/2.sql', 'x/migrations'], ['**/migrations/**']), ['db/migrations/1.sql', 'migrations/2.sql']);
  assert.deepStrictEqual(m(['infra/a/b.tf', 'infra.txt'], ['infra/']), ['infra/a/b.tf'], 'trailing slash: the folder');
  assert.deepStrictEqual(m(['a/x.lock', 'a/b/x.lock'], ['a/*.lock']), ['a/x.lock'], '* stays in one folder');
  assert.strictEqual(protect.clean('../x'), null);
  assert.strictEqual(protect.clean('/migrations'), '/migrations', 'a leading slash anchors, as in gitignore');
  assert.strictEqual(protect.clean('//server/x'), null);
  assert.strictEqual(protect.clean('/C:/x'), null);
  assert.deepStrictEqual(m(['migrations/1.sql', 'db/migrations/1.sql'], ['/migrations']), ['migrations/1.sql'], 'leading slash: only at the top');
  assert.deepStrictEqual(m(['src/a.js', 'packages/web/src/a.js'], ['src/**']), ['src/a.js', 'packages/web/src/a.js'], 'one name/**: any depth, so .claude/** covers nested ones');
  assert.deepStrictEqual(m(['src/a.js', 'packages/web/src/a.js'], ['/src/**']), ['src/a.js'], 'a leading slash anchors');
  assert.deepStrictEqual(m(['a/b/c', 'x/a/b/c'], ['a/b/**']), ['a/b/c'], 'a slash in the middle anchors');
  assert.strictEqual(protect.absRule('/r', '/migrations/'), 'Edit(//r/migrations/**)');
  assert.strictEqual(protect.absRule('/r', 'src/**'), 'Edit(//r/**/src/**)');
  assert.strictEqual(protect.clean('C:/x'), null);
  assert.strictEqual(protect.clean('a(b)'), null, 'no parentheses: they would end the rule');
  assert.strictEqual(protect.clean('.\\src\\x'), 'src/x');
  assert.strictEqual(protect.absRule('/home/u/r', 'CLAUDE.md'), 'Edit(//home/u/r/**/CLAUDE.md)');
  assert.strictEqual(protect.absRule('C:\\Users\\u\\r', '.github/workflows/**'), 'Edit(//c/Users/u/r/.github/workflows/**)');

  const dir = path.join(tmp, 'prot');
  repo(dir);
  store.create({ cwd: dir });
  // Keyed by the path git reports (on Windows the temp folder can be an 8.3 short name).
  const main = protect.tops(dir).main;
  assert.throws(() => repoconf.update(main, { protect: 'infra/**\n../bad' }), /relative/);
  repoconf.update(main, { protect: 'infra/**' });
  const pats = protect.patternsFor(main);
  assert.ok(pats.includes('infra/**') && pats.includes('CLAUDE.md'));
  const ask = protect.rulesFor(dir);
  const top = protect.tops(dir).top;
  assert.ok(ask.ask.includes(protect.absRule(top, 'infra/**')));
  // A plain name also covers what is inside a folder by that name, at any depth.
  assert.ok(ask.ask.includes(protect.absRule(top, 'CLAUDE.md')) && ask.ask.includes(`Edit(/${top.replace(/\\/g, '/').replace(/^([a-z]):/i, (m, d) => `/${d.toLowerCase()}`)}/**/CLAUDE.md/**)`));
  assert.ok(protect.rulesFor(dir, { unattended: true }).deny.length);
  assert.strictEqual(protect.rulesFor(path.join(tmp, 'nowhere')), null);
});

test('a turn passes instructions, subagents, output style and protected paths to the CLI', async () => {
  const dir = path.join(tmp, 'persona');
  repo(dir);
  const s = store.create({ cwd: dir });
  s.prefs = { instructions: 'Be terse.', outputStyle: 'Explanatory', agents: [{ name: 'tester', description: 'Runs tests', prompt: 'Run them.', tools: ['Bash'] }] };
  fs.writeFileSync(process.env.FAKE_ARGS_FILE, '');
  runner.send(s.id, 'plain hi');
  await done(s);
  const a = argsLog().find((x) => x.includes('--append-system-prompt'));
  assert.ok(a, 'instructions are passed');
  assert.strictEqual(a[a.indexOf('--append-system-prompt') + 1], 'Be terse.');
  assert.deepStrictEqual(JSON.parse(a[a.indexOf('--agents') + 1]), { tester: { description: 'Runs tests', prompt: 'Run them.', tools: ['Bash'] } });
  const st = JSON.parse(a[a.indexOf('--settings') + 1]);
  assert.strictEqual(st.outputStyle, 'Explanatory');
  assert.ok(st.permissions.ask.some((r) => r.endsWith('/.github/workflows/**)')));
  // Unattended turns get deny rules instead.
  fs.writeFileSync(process.env.FAKE_ARGS_FILE, '');
  runner.send(s.id, 'plain again', { unattended: true });
  await done(s);
  const b = argsLog().find((x) => x.includes('--settings'));
  assert.ok(JSON.parse(b[b.indexOf('--settings') + 1]).permissions.deny.length);
});

/* ---------- alerts ---------- */
test('alerts: formats, quiet hours, keys and presence', async () => {
  const s = { id: 'abc', number: 3, title: `Fix ${AWS}`, repo: 'r', status: 'idle', transcript: [] };
  assert.strictEqual(alerts.formatOf('https://ntfy.sh/topic'), 'ntfy');
  assert.strictEqual(alerts.formatOf('https://hooks.slack.com/services/x'), 'slack');
  assert.strictEqual(alerts.formatOf('https://discord.com/api/webhooks/1/x'), 'discord');
  assert.strictEqual(alerts.formatOf('https://example.com/hook'), 'json');
  const a = { kind: 'approval', title: '0003 needs an approval — “x”', text: `key ${AWS}` };
  const n = alerts.request('https://ntfy.sh/t', s, a);
  assert.ok(/^[\x20-\x7e]*$/.test(n.headers.Title), 'ntfy headers are ASCII');
  assert.strictEqual(n.headers.Priority, 'high');
  assert.ok(n.headers.Click.endsWith('/?chat=abc'));
  assert.ok(!n.body.includes(AWS), 'secrets are masked');
  assert.ok(JSON.parse(alerts.request('https://hooks.slack.com/services/x', s, a).body).text.includes('Open in the IDE'));
  assert.deepStrictEqual(JSON.parse(alerts.request('https://discord.com/api/webhooks/1/x', s, a).body).allowed_mentions, { parse: [] });
  const j = JSON.parse(alerts.request('https://example.com/h', s, a).body);
  assert.strictEqual(j.chat.number, 3);
  assert.ok(!j.chat.title.includes(AWS));
  const at = (h) => new Date(2026, 0, 1, h);
  assert.strictEqual(alerts.inQuietHours('22-7', at(23)), true);
  assert.strictEqual(alerts.inQuietHours('22-7', at(6)), true);
  assert.strictEqual(alerts.inQuietHours('22-7', at(12)), false);
  assert.strictEqual(alerts.inQuietHours('9-17', at(12)), true);
  assert.strictEqual(alerts.inQuietHours('', at(12)), false);

  // Keys: a finished turn, an approval only after it waited long enough, a watchdog card.
  const u = { kind: 'user', id: 'u1', text: 'go', at: Date.now() - 1000 };
  s.transcript = [u, { kind: 'assistant', text: 'done' }];
  s.endedAt = Date.now();
  assert.deepStrictEqual(alerts.pendingFor(s).map((x) => x.key), ['done:u1']);
  s.transcript.push({ kind: 'approval', id: 'ap1', state: 'pending', at: Date.now(), summary: 'Run ls' });
  s.status = 'working';
  assert.ok(!alerts.pendingFor(s).some((x) => x.kind === 'approval'), 'too fresh');
  assert.ok(alerts.pendingFor(s, Date.now() + 3 * 60e3).some((x) => x.key === 'ap:ap1'));

  // Delivery to a local server; each alert once; presence decides "away".
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push(JSON.parse(b));
      res.end('ok');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    config.update({ alertUrl: `http://127.0.0.1:${srv.address().port}/hook`, alertWhen: 'away', alertQuietHours: '' });
    const c = store.create({ cwd: tmp, title: 'alerting' });
    c.transcript.push({ kind: 'user', id: 'u9', text: 'x', at: Date.now() - 10 }, { kind: 'assistant', text: 'finished it' });
    c.endedAt = Date.now();
    alerts.beat('tab1', true);
    assert.strictEqual(alerts.scan(c).length, 0, 'someone is looking');
    assert.ok(c.alerted.includes(`done:u9`), 'remembered anyway');
    c.transcript.push({ kind: 'user', id: 'u10', text: 'y', at: Date.now() - 5 }, { kind: 'assistant', text: 'again' });
    c.endedAt = Date.now();
    alerts.beat('tab1', false);
    const sent = alerts.scan(c);
    assert.deepStrictEqual(sent.map((x) => x.key), ['done:u10']);
    assert.strictEqual(alerts.scan(c).length, 0, 'not twice');
    await until(() => got.length === 1);
    assert.strictEqual(got[0].event, 'done');
    assert.ok(got[0].url.endsWith(`/?chat=${c.id}`));
    await alerts.test();
    await until(() => got.length === 2);
    assert.strictEqual(got[1].event, 'test');
    config.update({ alertUrl: '' });
    await assert.rejects(alerts.test(), /Set an alert address/);
  } finally {
    srv.close();
    config.update({ alertUrl: '' });
  }
});

test('approval timeout: an unattended turn’s unanswered approval is denied with a note', async () => {
  config.update({ approvalTimeoutMin: 0.002 }); // about 120 ms
  try {
    const dir = path.join(tmp, 'aptimeout');
    repo(dir);
    const s = store.create({ cwd: dir });
    runner.send(s.id, 'write something', { unattended: true });
    await done(s);
    const card = s.transcript.find((t) => t.kind === 'approval');
    assert.ok(card.timedOut);
    assert.strictEqual(card.state, 'denied');
    assert.ok(s.transcript.some((t) => t.kind === 'note' && /^Denied “/.test(t.text)));
    assert.ok(/decision=deny/.test(s.transcript.filter((t) => t.kind === 'assistant').pop().text));
    // An attended chat waits (approvalTimeoutAll is off).
    const a = store.create({ cwd: dir });
    runner.send(a.id, 'write something');
    await until(() => a.transcript.some((t) => t.kind === 'approval'));
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(a.transcript.find((t) => t.kind === 'approval').state, 'pending');
    runner.stop(a.id);
    await done(a);
  } finally {
    config.update({ approvalTimeoutMin: 15 });
  }
});

/* ---------- follow-ups ---------- */
test('follow-ups: wait for the turn, keep order, pause on a stop, resume', async () => {
  const dir = path.join(tmp, 'fups');
  repo(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'needs approval'); // stays working until answered
  await until(() => s.transcript.some((t) => t.kind === 'approval' && t.state === 'pending'));
  followups.add(s, 'plain first');
  followups.add(s, 'plain second');
  assert.throws(() => followups.add(s, '   '), /Write the message/);
  assert.throws(() => followups.add(s, 'x', 'whenever'), /after the turn/);
  const [f1, f2] = s.followups;
  followups.move(s, f2.id, 'up');
  assert.deepStrictEqual(s.followups.map((f) => f.text), ['plain second', 'plain first']);
  followups.edit(s, f1.id, { text: 'plain first, edited' });
  const ap = s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending');
  runner.answer(s.id, ap.id, 'allow');
  // Each follow-up is its own turn, in order.
  await until(() => !s.followups.length && s.transcript.filter((t) => t.kind === 'user').length === 3);
  await done(s);
  assert.deepStrictEqual(s.transcript.filter((t) => t.kind === 'user').map((t) => t.text), ['needs approval', 'plain second', 'plain first, edited']);

  // A stopped turn pauses the queue until resumed.
  runner.send(s.id, 'needs approval again');
  await until(() => s.transcript.some((t) => t.kind === 'approval' && t.state === 'pending'));
  followups.add(s, 'plain later');
  runner.stop(s.id);
  await done(s);
  await until(() => s.followupsPaused);
  assert.strictEqual(s.followups.length, 1);
  assert.strictEqual(await followups.resume(s), true);
  await until(() => !s.followups.length);
  await done(s);
  assert.strictEqual(s.transcript.filter((t) => t.kind === 'user').pop().text, 'plain later');
});

test('follow-ups: an old watchdog card the user moved past does not pause the queue', async () => {
  const dir = path.join(tmp, 'fupwd');
  repo(dir);
  const s = store.create({ cwd: dir });
  s.transcript.push({ kind: 'watchdog', reason: 'old', at: Date.now() - 60e3 }, { kind: 'user', text: 'moved on', at: Date.now() });
  s.status = 'ready';
  s.followups = [{ id: 'f1', text: 'plain next', when: 'turn', at: Date.now() }];
  await followups.turnEnded(s, {});
  assert.ok(!s.followupsPaused);
  await until(() => s.transcript.some((t) => t.kind === 'user' && t.text === 'plain next'));
  await done(s);
  // A card from this turn does pause it.
  s.transcript.push({ kind: 'watchdog', reason: 'new', at: Date.now() });
  s.followups = [{ id: 'f2', text: 'plain later', when: 'turn', at: Date.now() }];
  await followups.turnEnded(s, {});
  assert.strictEqual(s.followupsPaused, 'The watchdog stopped the turn');
  followups.clear(s);
});

test('checks: Run while a run is going runs again when it ends, even with auto off', { skip: !require('../lib/platform').bash() && 'needs bash for the checks command' }, async () => {
  const checks = require('../lib/checks');
  const dir = path.join(tmp, 'rerun');
  repo(dir);
  const s = store.create({ cwd: dir });
  const main = await repoconf.mainTop(dir);
  repoconf.update(main, { checks: { command: 'echo run >> runs.log; sleep 0.3', auto: false } });
  checks.request(s);
  await until(() => checks.isRunning(s.id) && fs.existsSync(path.join(dir, 'runs.log')));
  checks.request(s); // asked again while it runs
  await until(() => !checks.isRunning(s.id) && fs.readFileSync(path.join(dir, 'runs.log'), 'utf8').split('\n').filter(Boolean).length === 2, 15000);
  await until(() => !checks.isRunning(s.id));
  repoconf.update(main, { checks: { command: '', auto: false } });
});

test('follow-ups after the checks: sent once they pass, paused when they fail', { skip: !require('../lib/platform').bash() && 'needs bash for the checks command' }, async () => {
  const dir = path.join(tmp, 'fupchecks');
  repo(dir);
  const s = store.create({ cwd: dir });
  const main = await repoconf.mainTop(dir);
  repoconf.update(main, { checks: { command: 'test ! -e bad.txt', auto: true } });
  runner.send(s.id, 'needs approval');
  await until(() => s.transcript.some((t) => t.kind === 'approval' && t.state === 'pending'));
  followups.add(s, 'plain after checks', 'checks');
  runner.answer(s.id, s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending').id, 'allow'); // writes x.txt
  await until(() => !s.followups.length, 15000);
  await done(s);
  assert.strictEqual(s.transcript.filter((t) => t.kind === 'user').pop().text, 'plain after checks');
  assert.ok(s.transcript.some((t) => t.kind === 'note' && /now that the checks pass/.test(t.text)));

  runner.send(s.id, 'edit:bad.txt=1');
  await until(() => runner.isRunning(s.id));
  followups.add(s, 'plain never', 'checks');
  await done(s);
  await until(() => s.followupsPaused, 15000);
  assert.match(s.followupsPaused, /checks/i);
  followups.clear(s);
  repoconf.update(main, { checks: { command: '', auto: false } });
});

/* ---------- since you left ---------- */
test('digest: what each chat did since a time, problems first; unread', () => {
  const t0 = Date.now() - 60e3;
  const a = { id: 'a', number: 1, title: 'A', status: 'idle', endedAt: Date.now(), transcript: [{ kind: 'user', text: 'old', at: t0 - 1000 }, { kind: 'user', text: 'go', at: t0 + 10, done: true }, { kind: 'assistant', text: 'All tests pass.', ts: t0 + 20, claims: [{ kind: 'tests', quote: 'All tests pass', state: 'contradicted' }] }, { kind: 'note', text: 'Merged 2 commits from x into main', ts: t0 + 30 }] };
  const b = { id: 'b', number: 2, title: 'B', status: 'waiting', endedAt: Date.now(), transcript: [{ kind: 'user', text: 'q', at: t0 + 5, done: true }, { kind: 'assistant', text: 'Which one?', ts: t0 + 6 }] };
  const c = { id: 'c', number: 3, title: 'C', status: 'idle', transcript: [{ kind: 'user', text: 'old', at: t0 - 5000 }] };
  const d = digest.compute(t0, { sessions: [a, b, c], spend: [{ t: t0 + 1, s: 'a', u: 0.25 }, { t: t0 - 10, s: 'a', u: 9 }] });
  assert.deepStrictEqual(d.rows.map((r) => r.id), ['b', 'a'], 'waiting first; untouched chats left out');
  assert.strictEqual(d.rows[1].cost, 0.25);
  assert.strictEqual(d.rows[1].turns, 1);
  assert.ok(d.rows[1].events.some((e) => /^Merged/.test(e.text)));
  assert.ok(d.rows[1].events.some((e) => e.kind === 'problem' && /last run failed/.test(e.text)));
  assert.deepStrictEqual(d.totals, { chats: 2, turns: 2, cost: 0.25, waiting: 1, problems: 1 });
  // stamp: new items get ts, older stamped ones stay.
  const s = { transcript: [{ kind: 'note', ts: 5 }, { kind: 'note' }, { kind: 'note' }] };
  digest.stamp(s, 99);
  assert.deepStrictEqual(s.transcript.map((t) => t.ts), [5, 99, 99]);
  // A note pushed just before an item with its own fresh `at` still gets a time; an old `at` stops.
  const now = Date.now();
  const w = { transcript: [{ kind: 'note', text: 'seen' }, { kind: 'user', at: now - 3600e3 }, { kind: 'note', text: 'Stopped by watchdog: x' }, { kind: 'watchdog', at: now }] };
  digest.stamp(w, now);
  assert.deepStrictEqual(w.transcript.map((t) => t.ts), [undefined, undefined, now, undefined]);
  assert.strictEqual(digest.unread({ endedAt: 10, seenAt: 5 }), true);
  assert.strictEqual(digest.unread({ endedAt: 10, seenAt: 20 }), false);
});

/* ---------- send to another chat ---------- */
test('handoff: quoted, fenced, redacted and labelled', () => {
  const s = { number: 12, title: `Auth ${AWS}`, transcript: [{ kind: 'assistant', text: 'Use ```js\nx\n``` here' }, { kind: 'diff', file: 'a.js', lines: [{ sign: '+', text: `k=${AWS}` }] }, { kind: 'thinking' }], checks: { command: 'npm test', state: 'fail', log: 'FAIL\nbad' }, review: { notes: [{ severity: 'bug', file: 'a.js', line: 3, title: 'T', detail: 'D' }] } };
  const m = handoff.build(s, { kind: 'item', index: 0 }, 'Look at this');
  assert.ok(m.startsWith('Look at this\n\nFrom chat 0012'));
  assert.ok(!m.includes(AWS), 'title redacted');
  assert.ok(m.includes('````\nUse ```js'), 'a longer fence than the body uses');
  const d = handoff.build(s, { kind: 'item', index: 1 });
  assert.ok(d.includes('```diff\na.js\n+ k=[redacted]'));
  assert.ok(handoff.build(s, { kind: 'checks' }).includes('the checks output (`npm test`, fail)'));
  const tok = handoff.build({ ...s, checks: { ...s.checks, command: `AWS_KEY=${AWS} npm test` } }, { kind: 'checks' });
  assert.ok(!tok.includes(AWS), 'the label is redacted too');
  assert.ok(handoff.build(s, { kind: 'text', text: 'z'.repeat(60_000) }, 'n'.repeat(9000)).length <= 20_000, 'fits a follow-up');
  assert.ok(handoff.build(s, { kind: 'review' }).includes('- bug a.js:3 — T: D'));
  assert.ok(handoff.build(s, { kind: 'text', text: 'picked' }).includes('a selection'));
  assert.throws(() => handoff.build(s, { kind: 'item', index: 2 }), /cannot be sent/);
  assert.throws(() => handoff.build(s, { kind: 'item', index: 9 }), /gone/);
  assert.throws(() => handoff.build(s, { kind: 'text', text: ' ' }), /Nothing to send/);
});

/* ---------- second review ---------- */
test('second review: notes from the model, tied to the tree; send to Claude; dismiss', async () => {
  const dir = path.join(tmp, 'review');
  repo(dir);
  const s = store.create({ cwd: dir, worktree: false });
  runner.send(s.id, 'edit:a.js=BLOCKME');
  await done(s);
  const r = await review.run(s);
  assert.strictEqual(r.verdict, 'blocking');
  assert.strictEqual(r.notes.length, 2);
  assert.strictEqual(r.notes[0].file, 'a.js');
  assert.ok(r.cost > 0);
  assert.deepStrictEqual(await review.freshness(s), { fresh: true });
  const prompt = argsLog().filter((x) => x[0] === 'json-schema').pop()[1];
  assert.ok(prompt.includes('edit:a.js=BLOCKME'), 'the request is in the prompt');
  assert.ok(prompt.includes('=== a.js'), 'the diff is in the prompt');
  fs.writeFileSync(path.join(dir, 'a.js'), 'changed again\n');
  assert.strictEqual((await review.freshness(s)).fresh, false);
  // Sending picks unsent notes, marks them, and a second send has nothing left.
  review.send(s, [r.notes[0].id]);
  await until(() => s.transcript.some((t) => t.kind === 'user' && /second reviewer/.test(t.text)));
  assert.ok(r.notes[0].sent && !r.notes[1].sent);
  runner.stop(s.id); // the fake asks for an approval
  await done(s);
  // With no ids, only the notes not sent yet go; then nothing is left.
  review.send(s);
  await until(() => s.transcript.filter((t) => t.kind === 'user' && /second reviewer/.test(t.text)).length === 2);
  assert.ok(/raised this:/.test(s.transcript.filter((t) => t.kind === 'user').pop().text) && /Naming/.test(s.transcript.filter((t) => t.kind === 'user').pop().text));
  runner.stop(s.id);
  await done(s);
  assert.throws(() => review.send(s), /already sent/);
  await assert.rejects(review.run(store.create({ cwd: path.join(tmp, 'nowhere-at-all') })), /not in a git repository|no changes/i);
});

/* ---------- PR comments, issues ---------- */
test('pr: review threads keep "sent" until someone answers; Closes #N; the message', () => {
  const json = (nodes) => ({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
  const c1 = { databaseId: 1, author: { login: 'rev' }, body: 'Hm', createdAt: new Date(1000).toISOString() };
  const node = (at, more = []) => ({ id: 'T1', isResolved: false, path: 'a.js', line: 4, comments: { nodes: [{ ...c1, createdAt: new Date(at).toISOString() }, ...more] } });
  const t1 = prlib.threadsFrom(json([node(1000)]));
  assert.strictEqual(t1[0].sentAt, null);
  t1[0].sentAt = 5000;
  assert.strictEqual(prlib.threadsFrom(json([node(1000)]), t1)[0].sentAt, 5000, 'no new comment: still sent');
  assert.strictEqual(prlib.threadsFrom(json([node(1000, [{ databaseId: 2, author: { login: 'rev' }, body: 'And?', createdAt: new Date(9000).toISOString() }])]), t1)[0].sentAt, null, 'a newer comment: new again');
  // Your own reply from here is known by id, so a clock ahead of yours does not unsend it.
  const mine = [{ ...t1[0], comments: [...t1[0].comments, { id: 3, author: 'you', body: 'Done', at: 4000 }] }];
  assert.strictEqual(prlib.threadsFrom(json([node(1000, [{ databaseId: 3, author: { login: 'me' }, body: 'Done', createdAt: new Date(9000).toISOString() }])]), mine)[0].sentAt, 5000, 'your own reply: still sent');
  const s = { issue: { number: 7 }, pr: { url: 'https://github.com/o/r/pull/1' } };
  assert.strictEqual(prlib.withCloses(s, 'Body'), 'Body\n\nCloses #7');
  assert.strictEqual(prlib.withCloses(s, 'Fixes #7 properly'), 'Fixes #7 properly');
  assert.strictEqual(prlib.withCloses({}, 'Body'), 'Body');
  const msg = prlib.threadsMessage(s, t1);
  assert.ok(msg.includes('`a.js:4`') && msg.includes('@rev: Hm'));
  const sent = [];
  const c = { id: 'x', pr: { url: s.pr.url, threads: [{ ...t1[0], sentAt: null }, { id: 'T2', resolved: true, comments: [{ author: 'a', body: 'b' }] }] } };
  prlib.sendThreads(c, null, (id, text) => sent.push(text));
  assert.strictEqual(sent.length, 1);
  assert.ok(c.pr.threads[0].sentAt);
  assert.throws(() => prlib.sendThreads(c, null, () => {}), /No open review comments/);
});

test('issues: list and view through gh; the first message quotes the issue', { skip: WIN && 'the fake gh is a shebang script' }, async () => {
  const dir = path.join(tmp, 'iss');
  repo(dir);
  const list = await issues.list(dir, { search: 'crash', label: 'bug' });
  assert.deepStrictEqual(list.map((i) => i.number), [7, 9]);
  assert.strictEqual(list[0].comments, 2);
  const log = fs.readFileSync(process.env.FAKE_GH_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const call = log.find((a) => a[0] === 'issue' && a[1] === 'list');
  assert.ok(call.includes('--search') && call.includes('crash') && call.includes('--label'));
  await assert.rejects(issues.list(dir, { label: 'a\nb' }), /not valid/);
  const i = await issues.view(dir, 7);
  const m = issues.message(i, { prefix: 'Keep it small.' });
  assert.ok(m.startsWith('Keep it small.\n\nWork on GitHub issue #7: Crash on empty input'));
  assert.ok(m.includes('<issue>') && m.includes('@bob:\nSame here.'));
  assert.ok(!m.includes(AWS), 'secrets in the issue are masked');
  // A long issue and discussion still fit one task, keeping the newest comments.
  const long = { number: 1, title: 'T'.repeat(1000), url: '', labels: [], body: 'b'.repeat(50_000), comments: Array.from({ length: 10 }, (_, k) => ({ author: `u${k}`, body: `${k}`.repeat(5000) })) };
  const lm = issues.message(long, { prefix: 'p'.repeat(30_000) });
  assert.ok(lm.length < 20_000, String(lm.length));
  assert.ok(lm.includes('@u9:') && lm.includes('</comments>'));
  assert.ok(issues.message({ ...long, labels: Array.from({ length: 200 }, (_, k) => `label-${k}`.padEnd(50, 'x')) }, { prefix: 'p'.repeat(30_000) }).length < 20_000, 'labels are capped too');
  await assert.rejects(issues.view(dir, 404), /Could not resolve/);
  await assert.rejects(issues.view(dir, 'x'), /not an issue number/);
});

/* ---------- wrap-up ---------- */
test('wrap-up: each worktree’s state', async () => {
  const dir = path.join(tmp, 'wrap');
  const g = repo(dir);
  const mk = async () => {
    const s = store.create({ cwd: dir });
    s.worktree = await worktree.create(dir, s.number, `w${s.number}`);
    s.cwd = s.worktree.path;
    return s;
  };
  const clean = await mk();
  const dirty = await mk();
  fs.writeFileSync(path.join(dirty.cwd, 'new.txt'), 'x');
  const ahead = await mk();
  fs.writeFileSync(path.join(ahead.cwd, 'c.txt'), 'x');
  execFileSync('git', ['add', '.'], { cwd: ahead.cwd });
  execFileSync('git', ['commit', '-qm', 'c'], { cwd: ahead.cwd });
  const merged = await mk();
  fs.writeFileSync(path.join(merged.cwd, 'm.txt'), 'x');
  execFileSync('git', ['add', '.'], { cwd: merged.cwd });
  execFileSync('git', ['commit', '-qm', 'm'], { cwd: merged.cwd });
  g('merge', '-q', '--no-edit', merged.worktree.branch);
  const rows = await wrapup.list();
  const by = Object.fromEntries(rows.filter((r) => [clean, dirty, ahead, merged].some((s) => s.id === r.id)).map((r) => [r.id, r]));
  assert.strictEqual(by[clean.id].state, 'clean');
  assert.strictEqual(by[dirty.id].state, 'dirty');
  assert.strictEqual(by[ahead.id].state, 'unmerged');
  assert.strictEqual(by[ahead.id].ahead, 1);
  assert.strictEqual(by[merged.id].state, 'merged');
  assert.strictEqual(by[ahead.id].unpushed, null, 'no upstream');
  assert.ok(by[dirty.id].size.bytes > 0);
  const order = rows.map((r) => r.state);
  assert.ok(order.indexOf('dirty') < order.indexOf('unmerged') && order.indexOf('unmerged') < order.indexOf('merged'), 'what needs you first');
  // A worktree whose folder is gone.
  fs.rmSync(clean.cwd, { recursive: true, force: true });
  assert.strictEqual((await wrapup.rowFor(clean)).state, 'gone');
});

/* ---------- HTTP ---------- */
test('HTTP: presence, digest, seen, follow-ups, handoff, persona, review, protected merge gate, issues, wrap-up', async () => {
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
    assert.strictEqual((await post('presence', { id: 'tab', visible: true })).status, 200);
    assert.strictEqual(alerts.away(), false);
    const dir = path.join(tmp, 'http');
    repo(dir);
    const s = store.create({ cwd: dir, title: 'web' });
    runner.send(s.id, 'plain hello');
    await done(s);
    const d = await get(`digest?since=${Date.now() - 60e3}`);
    assert.ok(d.body.rows.some((r) => r.id === s.id));
    assert.ok(digest.unread(s));
    assert.strictEqual((await post('seen', { ids: [s.id] })).status, 200);
    assert.ok(!digest.unread(s));

    // Persona through prefs, validated.
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { outputStyle: 'bad;name' })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { agents: [{ name: 'Bad Name', description: 'd', prompt: 'p' }] })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { agents: [{ name: 'a', description: '', prompt: 'p' }] })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { agents: [{ name: 'a', description: 'd', prompt: 'p' }, { name: 'a', description: 'd', prompt: 'p' }] })).status, 400);
    const ok = await post(`sessions/${s.id}/prefs`, { instructions: 'Short answers.', agents: [{ name: 'doc-writer', description: 'Writes docs', prompt: 'Write docs.', tools: 'Read, Write' }] });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(s.prefs.agents[0].tools, ['Read', 'Write']);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { instructions: '', agents: null })).status, 200);
    assert.strictEqual(s.prefs.instructions, null);

    // Follow-ups over HTTP: an idle chat sends a "turn" follow-up at once.
    const f = await post(`sessions/${s.id}/followups`, { action: 'add', text: 'plain via http' });
    assert.strictEqual(f.status, 200);
    await until(() => s.transcript.some((t) => t.kind === 'user' && t.text === 'plain via http'));
    await done(s);
    assert.strictEqual((await post(`sessions/${s.id}/followups`, { action: 'nope' })).status, 409);

    // Handoff: to an idle chat it is sent; to a working one it waits as a follow-up.
    const to = store.create({ cwd: dir, title: 'receiver' });
    const h = await post(`sessions/${s.id}/handoff`, { to: to.id, source: { kind: 'item', index: s.transcript.findIndex((t) => t.kind === 'assistant') }, note: 'FYI' });
    assert.deepStrictEqual(h.body, { sent: true, to: to.id });
    await until(() => to.transcript.some((t) => t.kind === 'user' && /From chat/.test(t.text)));
    await done(to);
    runner.send(to.id, 'needs approval');
    await until(() => to.transcript.some((t) => t.kind === 'approval' && t.state === 'pending'));
    const q = await post(`sessions/${s.id}/handoff`, { to: to.id, source: { kind: 'text', text: 'later' } });
    assert.strictEqual(q.body.queued, true);
    assert.strictEqual(to.followups.length, 1);
    assert.strictEqual((await post(`sessions/${s.id}/handoff`, { to: s.id, source: { kind: 'text', text: 'x' } })).status, 409);
    // The biggest handoff still fits a follow-up.
    const big = await post(`sessions/${s.id}/handoff`, { to: to.id, source: { kind: 'text', text: 'y'.repeat(50_000) }, note: 'n'.repeat(5000) });
    assert.strictEqual(big.body.queued, true, JSON.stringify(big.body));
    followups.remove(to, to.followups[1].id);
    // Stop everything pauses the queue: the stopped turn does not send the next follow-up.
    const sa = await post('stop-all', {});
    assert.strictEqual(sa.status, 200);
    assert.ok(sa.body.followupsPaused.some((x) => x.id === to.id));
    await done(to);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(to.followupsPaused, 'Stopped by Stop everything');
    assert.strictEqual(to.followups.length, 1);
    assert.ok(!to.transcript.some((t) => t.kind === 'user' && /a selection/.test(t.text)), 'nothing sent after the stop');
    followups.clear(to);

    // Merge gates: a protected path, then the second review's blocking verdict.
    const w = store.create({ cwd: dir, title: 'wt' });
    w.worktree = await worktree.create(dir, w.number, 'wt');
    w.cwd = w.worktree.path;
    fs.mkdirSync(path.join(w.cwd, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(w.cwd, '.github', 'workflows', 'ci.yml'), 'BLOCKME\n');
    await gitlib.commit(w.worktree.path, 'ci', { force: true });
    const g1 = await post(`sessions/${w.id}/worktree`, { action: 'merge' });
    assert.strictEqual(g1.body.code, 'protected');
    assert.deepStrictEqual(g1.body.protected.map((x) => x.file), ['.github/workflows/ci.yml']);
    assert.strictEqual((await post(`sessions/${w.id}/review`, { action: 'run' })).status, 200);
    await until(() => w.review && w.review.state === 'done');
    const g2 = await post(`sessions/${w.id}/worktree`, { action: 'merge', force: { protected: true } });
    assert.strictEqual(g2.body.code, 'review');
    assert.strictEqual(g2.body.review, 'blocking');
    // Review before merge: a dismissed review is a missing one.
    config.update({ reviewBeforeMerge: true });
    assert.strictEqual((await post(`sessions/${w.id}/review`, { action: 'dismiss' })).status, 200);
    const g3 = await post(`sessions/${w.id}/worktree`, { action: 'merge', force: { protected: true } });
    assert.strictEqual(g3.body.review, 'missing');
    config.update({ reviewBeforeMerge: false });
    const merged = await post(`sessions/${w.id}/worktree`, { action: 'merge', force: { protected: true } });
    assert.strictEqual(merged.status, 200);
    // Moving a protected file away counts as changing it (no rename detection).
    const mv = store.create({ cwd: dir, title: 'mv' });
    mv.worktree = await worktree.create(dir, mv.number, 'mv');
    mv.cwd = mv.worktree.path;
    fs.mkdirSync(path.join(mv.cwd, 'old'));
    fs.renameSync(path.join(mv.cwd, '.github', 'workflows', 'ci.yml'), path.join(mv.cwd, 'old', 'ci.yml'));
    await gitlib.commit(mv.cwd, 'move ci', { force: true });
    const g4 = await post(`sessions/${mv.id}/worktree`, { action: 'merge', force: { overlap: true } });
    assert.strictEqual(g4.body.code, 'protected', JSON.stringify(g4.body));
    assert.ok(g4.body.protected.some((x) => x.file === '.github/workflows/ci.yml'));

    // Repository protect list through repo-config.
    assert.strictEqual((await post('repo-config', { cwd: dir, protect: 'infra/**\n../abs' })).status, 400);
    assert.strictEqual((await post('repo-config', { cwd: dir, protect: 'infra/**' })).status, 200);
    assert.deepStrictEqual(repoconf.get(await repoconf.mainTop(dir)).protect, ['infra/**']);
    assert.ok((await get(`repo-config?cwd=${encodeURIComponent(dir)}`)).body.protectDefaults.includes('CLAUDE.md'));

    // Wrap-up: remove only what is safe.
    const wu = await get('wrapup');
    const row = wu.body.rows.find((r) => r.id === w.id);
    assert.strictEqual(row.state, 'merged');
    const dirty = store.create({ cwd: dir, title: 'dirty' });
    dirty.worktree = await worktree.create(dir, dirty.number, 'dirty');
    fs.writeFileSync(path.join(dirty.worktree.path, 'z.txt'), 'z');
    const res = await post('wrapup', { action: 'remove', ids: [w.id, dirty.id] });
    assert.deepStrictEqual(res.body.results.map((r) => r.ok), [true, false]);
    assert.match(res.body.results[1].error, /uncommitted/);
    assert.ok(w.worktree.removed);
    assert.strictEqual((await post('wrapup', { action: 'explode', ids: [] })).body.error, 'Unknown action');

    if (!WIN) {
      const il = await get(`issues?cwd=${encodeURIComponent(dir)}`);
      assert.deepStrictEqual(il.body.issues.map((i) => i.number), [7, 9]);
      const st = await post('issues/start', { cwd: dir, numbers: [7], worktree: false, instructions: 'Be careful.' });
      assert.strictEqual(st.status, 201);
      const c = store.get(st.body.ids[0]);
      assert.strictEqual(c.issue.number, 7);
      assert.strictEqual(c.title, '#7 Crash on empty input');
      assert.strictEqual(c.prefs.instructions, 'Be careful.');
      await until(() => c.transcript.some((t) => t.kind === 'user' && /Work on GitHub issue #7/.test(t.text)));
      runner.stop(c.id); // the fake asks for an approval
      await done(c);
      assert.strictEqual((await post('issues/start', { cwd: dir, numbers: [] })).status, 400);
    }
  } finally {
    server.close();
  }
});
