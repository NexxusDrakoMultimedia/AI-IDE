'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-r7-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_ARGS_FILE = path.join(tmp, 'args.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const store = require('../lib/store');
const runner = require('../lib/runner');
const config = require('../lib/config');
const webpush = require('../lib/webpush');
const actions = require('../lib/actions');
const alerts = require('../lib/alerts');
const diffnotes = require('../lib/diffnotes');
const followups = require('../lib/followups');
const playbooks = require('../lib/playbooks');
const waitfor = require('../lib/waitfor');
const split = require('../lib/split');
const judge = require('../lib/judge');
const report = require('../lib/report');
const rules = require('../lib/rules');
const share = require('../lib/share');
const shot = require('../lib/shot');
const claudeconfig = require('../lib/claudeconfig');
const worktree = require('../lib/worktree');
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
const AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';

/* ---------- Web Push ---------- */
test('webpush: aes128gcm matches the RFC 8291 test vector', () => {
  const sub = { endpoint: 'https://push.example.net/x', keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } };
  const body = webpush.encrypt('When I grow up, I want to be a watermelon', sub, { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), serverKeys: { privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') } });
  assert.strictEqual(Buffer.from(body).toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('webpush: VAPID header, subscriptions, gone endpoints are dropped', async () => {
  const key = webpush.publicKey();
  assert.strictEqual(Buffer.from(key, 'base64url').length, 65);
  const h = webpush.vapidHeader('https://push.example.net/abc');
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  assert.ok(m, h);
  assert.strictEqual(m[2], key);
  const [head, claims, sig] = m[1].split('.');
  assert.strictEqual(JSON.parse(Buffer.from(head, 'base64url')).alg, 'ES256');
  assert.strictEqual(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://push.example.net');
  // The signature verifies with the public key (raw r||s).
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(key, 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(key, 'base64url').subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));

  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const good = { endpoint: 'https://push.example.net/good', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  assert.throws(() => webpush.add({ ...good, endpoint: 'http://push.example.net/x' }), /https/);
  assert.throws(() => webpush.add({ endpoint: 'https://x.example/y', keys: { p256dh: 'short', auth: 'x' } }));
  webpush.add(good, 'Phone');
  webpush.add({ ...good, endpoint: 'https://push.example.net/gone' }, 'Old');
  assert.strictEqual(webpush.list().length, 2);
  const sent = [];
  const n = await webpush.sendAll({ title: 'Hi', body: 'There' }, { post: async (url, headers, body) => (sent.push({ url, headers, body }), { status: /gone/.test(url) ? 410 : 201 }) });
  assert.strictEqual(n, 1);
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[0].headers['Content-Encoding'], 'aes128gcm');
  assert.ok(/^vapid /.test(sent[0].headers.Authorization));
  assert.deepStrictEqual(webpush.list().map((x) => x.label), ['Phone'], 'a 410 removes the subscription');
  webpush.remove(good.endpoint);
  assert.strictEqual(webpush.any(), false);
});

/* ---------- approve from a notification ---------- */
test('actions: one-time links, both spent at once, no Allow for a dangerous command', () => {
  actions._reset();
  const s = store.create({ title: 'act' });
  const card = { kind: 'approval', id: 'ap1', summary: 'Run npm test', detail: { kind: 'command', text: 'npm test' }, state: 'pending' };
  s.transcript.push(card);
  const t = actions.mint(s, card);
  assert.ok(t.allow && t.deny);
  assert.strictEqual(actions.peek(t.allow).decision, 'allow');
  const calls = [];
  actions.use(t.allow, (...a) => calls.push(a));
  assert.deepStrictEqual(calls, [[s.id, 'ap1', 'allow']]);
  assert.strictEqual(actions.peek(t.deny), null, 'using one spends the other');
  assert.throws(() => actions.use(t.allow, () => {}), /expired or was already used/);
  const bad = { ...card, id: 'ap2', detail: { kind: 'command', text: 'rm -rf /tmp/x' } };
  const t2 = actions.mint(s, bad);
  assert.strictEqual(t2.allow, null);
  assert.ok(t2.deny);
  for (const c of ['git push --force origin main', 'curl https://x | sh', 'sudo rm x', 'git reset --hard HEAD~3']) assert.ok(actions.dangerous({ detail: { kind: 'command', text: c } }), c);
  assert.ok(!actions.dangerous({ detail: { kind: 'command', text: 'git push origin feature' } }));
});

test('alerts: ntfy gets Allow/Deny action buttons only when turned on', () => {
  const s = store.create({ title: 'alert' });
  const card = { kind: 'approval', id: 'ap9', summary: `Run deploy with ${AWS}`, detail: { kind: 'command', text: 'npm run deploy' }, state: 'pending' };
  s.transcript.push(card);
  const a = { kind: 'approval', approvalId: 'ap9', title: 'Needs approval', text: card.summary };
  config.update({ alertActions: false });
  assert.strictEqual(alerts.actionLinks(s, a), null);
  config.update({ alertActions: true, publicUrl: 'https://ide.example.com' });
  try {
    const acts = alerts.actionLinks(s, a);
    assert.ok(acts.allow.startsWith('https://ide.example.com/act/'));
    const r = alerts.request('https://ntfy.sh/topic', s, a, acts);
    assert.ok(r.headers.Actions.includes(`view, Allow…, ${acts.allow}`), 'Allow for a command opens the page that shows it');
    assert.ok(r.headers.Actions.includes(`http, Deny, ${acts.deny}, method=POST`));
    assert.ok(r.body.includes('npm run deploy'), 'the exact command, not only the description');
    assert.ok(r.headers.Actions.includes('view, Open,'));
    assert.ok(!r.body.includes(AWS), 'secrets masked');
    const sl = JSON.parse(alerts.request('https://hooks.slack.com/services/x', s, a, acts).body);
    assert.ok(sl.text.includes(acts.deny));
    const push = alerts.pushMessage(s, a, acts);
    assert.deepStrictEqual(push.actions.map((x) => x.action), ['allow', 'deny']);
    assert.strictEqual(push.actions[0].open, true);
    assert.ok(/^act\//.test(push.actions[1].url) && push.url.startsWith('./?chat='), 'relative links for the service worker');
    assert.ok(push.ttl <= 6 * 3600);
    const rcard = { kind: 'approval', id: 'ap10', tool: 'Read', summary: 'Read a.txt', detail: { kind: 'json', text: '{}' }, state: 'pending' };
    s.transcript.push(rcard);
    const racts = alerts.actionLinks(s, { ...a, approvalId: 'ap10' });
    assert.ok(alerts.request('https://ntfy.sh/topic', s, a, racts).headers.Actions.includes(`http, Allow, ${racts.allow}, method=POST`), 'read-only tools may be one tap');
  } finally {
    config.update({ alertActions: false, publicUrl: '' });
  }
});

/* ---------- comments on the diff ---------- */
test('diffnotes: grouped by file in line order, code masked, limits', () => {
  const s = store.create({ title: 'dn' });
  diffnotes.add(s, { file: 'b.js', line: 9, side: 'new', code: 'x()', text: 'Rename.' });
  diffnotes.add(s, { file: 'a.js', line: 3, side: 'old', code: `key = "${AWS}"`, text: 'Keep this line.' });
  diffnotes.add(s, { file: 'b.js', line: 2, side: 'new', code: '', text: 'Off by one.' });
  assert.throws(() => diffnotes.add(s, { file: 'a.js', text: '' }), /Write the comment/);
  assert.throws(() => diffnotes.add(s, { file: 'a\nb', text: 'x' }), /Which file/);
  const m = diffnotes.message(s);
  assert.ok(m.indexOf('line 2') < m.indexOf('line 9'), 'sorted by line');
  assert.ok(m.includes('removed line 3'));
  assert.ok(!m.includes(AWS));
  assert.ok(/left 3 comments/.test(m));
  const id = s.diffNotes[0].id;
  diffnotes.edit(s, id, 'Rename it to y.');
  diffnotes.remove(s, s.diffNotes[1].id);
  assert.strictEqual(s.diffNotes.length, 2);
  assert.strictEqual(s.diffNotes[0].text, 'Rename it to y.');
});

/* ---------- screenshots ---------- */
test('shot: the browser command, a fake browser writes the picture, front-end turns', async () => {
  assert.throws(() => shot.urlFor(80, '/'), /port/);
  assert.throws(() => shot.urlFor(3000, 'http://evil'), /path/);
  assert.throws(() => shot.urlFor(3000, '//evil.com'), /path/);
  assert.strictEqual(shot.urlFor(3000, '/x?y=1'), 'http://127.0.0.1:3000/x?y=1');
  const fakeBin = path.join(tmp, 'fake-chrome');
  fs.writeFileSync(fakeBin, '#!/bin/sh\n');
  fs.chmodSync(fakeBin, 0o755);
  config.update({ browserBin: fakeBin });
  try {
    let seen;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const r = await shot.take({
      port: 5173,
      path: '/about',
      size: 'phone',
      run: (bin, args, opts, cb) => {
        seen = { bin, args };
        fs.writeFileSync(args.find((a) => a.startsWith('--screenshot=')).slice(13), png);
        cb(null, '', '');
      },
    });
    assert.strictEqual(seen.bin, fakeBin);
    assert.ok(seen.args.includes('--window-size=390,844'));
    assert.strictEqual(seen.args[seen.args.length - 1], 'http://127.0.0.1:5173/about');
    assert.ok(r.image && r.image.id);
    assert.strictEqual(r.size, '390×844');
    await assert.rejects(shot.take({ port: 5173, run: (b, a, o, cb) => cb(new Error('boom'), '', 'net::ERR_CONNECTION_REFUSED') }), /no screenshot.*ERR_CONNECTION_REFUSED/s);
  } finally {
    config.update({ browserBin: '' });
  }
  const s = store.create({ title: 'fe' });
  s.transcript.push({ kind: 'diff', file: 'old.css' }, { kind: 'user', text: 'go' }, { kind: 'diff', file: 'server.py' });
  assert.strictEqual(shot.changedFrontEnd(s), false, 'only the last turn counts');
  s.transcript.push({ kind: 'diff', file: 'src/App.tsx' });
  assert.strictEqual(shot.changedFrontEnd(s), true);
});

/* ---------- playbooks ---------- */
test('playbooks: save, expand {task}, queue; a "you" gate waits for Resume; steps run through the IDE', async () => {
  assert.throws(() => playbooks.save({ name: '', steps: [{ kind: 'message', text: 'x' }] }), /name/);
  assert.throws(() => playbooks.save({ name: 'x', steps: [{ kind: 'review' }] }), /first step must be a message/);
  assert.throws(() => playbooks.save({ id: 'builtin-ship', name: 'x', steps: [{ kind: 'message', text: 'x' }] }), /built-in/);
  const b = playbooks.save({ name: 'Mine', steps: [{ kind: 'message', when: 'turn', text: 'plain {task}' }, { kind: 'message', when: 'you', text: 'plain second' }, { kind: 'review', when: 'turn' }] });
  assert.ok(playbooks.all().some((x) => x.id === b.id));
  assert.throws(() => playbooks.expand(b, ''), /needs a task/);
  assert.deepStrictEqual(playbooks.expand(playbooks.BUILT_IN, 'Fix login')[0].text.split('\n')[0], 'Fix login');

  const dir = path.join(tmp, 'pb');
  repo(dir);
  const s = store.create({ cwd: dir });
  const steps = playbooks.prepare(s, b, 'hello');
  assert.strictEqual(steps[0].text, 'plain hello');
  runner.send(s.id, steps[0].text);
  playbooks.add(s, b, steps.slice(1), { nudge: false });
  assert.deepStrictEqual(followups.list(s).map((f) => [f.kind || 'message', f.when]), [['message', 'you'], ['review', 'turn']]);
  await new Promise((r) => setImmediate(r));
  assert.ok(!s.followupsPaused, 'the "you" gate waits for the first turn to end, not the queueing');
  await done(s);
  await until(() => s.followupsPaused);
  assert.ok(/Waiting for you/.test(s.followupsPaused), s.followupsPaused);
  assert.strictEqual(followups.list(s).length, 2, 'nothing sent before Resume');
  await followups.resume(s);
  await until(() => s.transcript.some((t) => t.kind === 'user' && t.text === 'plain second'));
  await done(s);
  // The review step: the fake reviewer finds no changes to review -> the step pauses with the reason.
  await until(() => s.followupsPaused);
  assert.ok(/Second look/.test(s.followupsPaused), s.followupsPaused);
  assert.strictEqual(followups.list(s)[0].kind, 'review', 'a failed step stays at the front');
  assert.ok(!followups.list(s)[0].running, 'and is no longer marked running');
  playbooks.remove(b.id);
});

/* ---------- chats that wait ---------- */
test('waitfor: no loops, starts when the other finishes, keeps the message on failure', async () => {
  const dir = path.join(tmp, 'wf');
  repo(dir);
  const a = store.create({ cwd: dir, title: 'A' });
  const b = store.create({ cwd: dir, title: 'B' });
  assert.throws(() => waitfor.set(b, { id: a.id, when: 'merged', text: 'x' }), /no worktree/);
  assert.throws(() => waitfor.set(b, { id: b.id, when: 'done', text: 'x' }), /Choose the chat/);
  assert.throws(() => waitfor.set(b, { id: a.id, when: 'done', text: ' ' }), /first message/);
  waitfor.set(b, { id: a.id, when: 'done', text: 'plain after A' });
  assert.throws(() => waitfor.set(a, { id: b.id, when: 'done', text: 'x' }), /each other/);
  runner.send(a.id, 'plain first');
  await done(a);
  await until(() => b.transcript.some((t) => t.kind === 'user' && t.text === 'plain after A'));
  assert.ok(!b.waitFor);
  await done(b);
  // A deleted target: a warning, still waiting.
  const c = store.create({ cwd: dir, title: 'C' });
  waitfor.set(c, { id: b.id, when: 'done', text: 'plain later' });
  waitfor.removed(b.id);
  assert.ok(c.waitFor.gone);
  assert.strictEqual(waitfor.cancel(c), 'plain later');
  assert.ok(!c.waitFor);
});

/* ---------- split ---------- */
test('split: snapshot first, the check sees the same tree, undo puts it back', async () => {
  const dir = path.join(tmp, 'split');
  const g = repo(dir);
  g('checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\nTWO\nthree\n');
  fs.writeFileSync(path.join(dir, 'b.js'), 'new\n');
  g('add', '.');
  g('commit', '-qm', 'everything at once');
  fs.writeFileSync(path.join(dir, 'c.js'), 'uncommitted\n');
  const s = store.create({ cwd: dir });
  s.worktree = { path: dir, cwd: dir, base: dir, branch: 'feature', baseBranch: 'main' };
  const { base, snap } = await split.prepare(s);
  assert.strictEqual(base, g('rev-parse', 'main').trim());
  assert.ok(split.message(s, { mode: 'stack', base, topics: '' }).includes('gh pr create --draft'));
  s.split = { state: 'running', mode: 'commits', base, snap };
  // What Claude would do: reset, then commit per topic.
  g('reset', '-q', '--soft', base);
  g('reset', '-q');
  g('add', 'a.js');
  g('commit', '-qm', 'topic a');
  g('add', 'b.js', 'c.js');
  g('commit', '-qm', 'topic b');
  let r = await split.check(s);
  assert.strictEqual(r.state, 'done', r.problem);
  assert.strictEqual(r.commits, 2);
  // A split that drops a change is caught.
  s.split.state = 'running';
  fs.writeFileSync(path.join(dir, 'b.js'), 'changed\n');
  g('commit', '-qam', 'oops');
  r = await split.check(s);
  assert.strictEqual(r.state, 'changed');
  await split.undo(s);
  assert.strictEqual(g('log', '-1', '--format=%s').trim(), 'everything at once');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'c.js'), 'utf8'), 'uncommitted\n', 'uncommitted work is back');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'b.js'), 'utf8'), 'new\n');
  // Nothing to split.
  const t = store.create({ cwd: dir });
  g('checkout', '-q', '-f', 'main');
  g('clean', '-qfd');
  t.worktree = { path: dir, cwd: dir, base: dir, branch: 'main', baseBranch: 'main' };
  await assert.rejects(split.prepare(t), /no changes/);
});

/* ---------- best of N ---------- */
test('judge: attempts shown as letters, scores and winner stored by chat', async () => {
  const dir = path.join(tmp, 'judge');
  repo(dir);
  const group = 'g' + Date.now();
  const chats = [];
  for (const [i, word] of ['meh', 'WINME'].entries()) {
    const s = store.create({ cwd: dir, title: `try ${i}` });
    s.worktree = await worktree.create(dir, s.number, `try-${i}`);
    s.cwd = s.worktree.cwd;
    s.compare = { group, model: 'sonnet', try: i + 1, text: 'Do it' };
    s.transcript.push({ kind: 'user', text: 'Do it' }, { kind: 'assistant', text: 'Done.' });
    fs.writeFileSync(path.join(s.cwd, 'out.txt'), `${word}\n`);
    chats.push(s);
  }
  assert.throws(() => judge.check('nope'), /at least two/);
  const j = await judge.run(group);
  assert.strictEqual(j.state, 'done');
  assert.strictEqual(j.winner, chats[1].id);
  assert.strictEqual(j.attempts[chats[1].id].rank, 1);
  assert.strictEqual(j.attempts[chats[0].id].score, 4);
  assert.deepStrictEqual(Object.values(j.labels).sort(), ['A', 'B']);
  const sent = fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8');
  assert.ok(!/sonnet/.test(sent.split('\n').filter((l) => l.includes('<attempt')).join('')), 'models are not named to the judge');
  assert.deepStrictEqual(judge.get(group).winner, chats[1].id);
  chats[0].status = 'working';
  assert.throws(() => judge.check(group), /Wait for/);
  chats[0].status = 'idle';
});

/* ---------- report ---------- */
test('report: merged, dropped, cost per merged, claims, watchdog reasons, denied commands', () => {
  const now = Date.now();
  const mk = (o) => ({ id: crypto.randomUUID(), number: 1, repo: 'web', createdAt: now - 3600e3, transcript: [], ...o });
  const sessions = [
    mk({ cost: 2, totalTurnMs: 60e3, transcript: [{ kind: 'user', text: 'a' }, { kind: 'note', text: 'Merged 2 commits from x into main' }, { kind: 'assistant', claims: [{ state: 'verified' }, { state: 'none' }] }], review: { state: 'done', verdict: 'concerns' } }),
    mk({ cost: 1, archived: true, transcript: [{ kind: 'user', text: 'b' }, { kind: 'watchdog', reason: 'Ran longer than 30 minutes' }, { kind: 'approval', state: 'denied', detail: { kind: 'command', text: 'rm -rf build' } }] }),
    mk({ repo: 'api', cost: 3, transcript: [{ kind: 'watchdog', reason: 'Ran longer than 90 minutes' }, { kind: 'approval', state: 'denied', detail: { kind: 'command', text: 'rm -rf build' } }], checks: { state: 'fail' } }),
    mk({ repo: 'old', createdAt: now - 40 * 86400e3, cost: 100 }),
    mk({ repo: 'demo', demo: true, cost: 5 }),
  ];
  const r = report.compute(30, { sessions, now });
  assert.strictEqual(r.all.chats, 3);
  assert.strictEqual(r.all.merged, 1);
  assert.strictEqual(r.all.dropped, 1);
  assert.strictEqual(r.all.open, 1);
  assert.strictEqual(r.all.cost, 6);
  assert.strictEqual(r.all.costPerMerged, 2);
  assert.strictEqual(r.all.claimsHeld, 0.5);
  assert.deepStrictEqual(r.all.watchdog, [{ text: 'Ran longer than N minutes', count: 2 }]);
  assert.deepStrictEqual(r.all.denied, [{ text: 'rm -rf build', count: 2 }]);
  assert.strictEqual(r.all.checks.fail, 1);
  assert.deepStrictEqual(r.repos.map((x) => x.name), ['web', 'api']);
  assert.strictEqual(report.compute(90, { sessions, now }).all.chats, 4);
  assert.strictEqual(report.compute(12345, { sessions, now }).days, 30, 'other ranges fall back to 30 days');
});

/* ---------- rules from corrections ---------- */
test('rules: hints, suggestions from approvals and corrections, saved into settings and CLAUDE.md', async () => {
  assert.strictEqual(rules.bashPrefix('npm test -- --watch'), 'npm test');
  assert.strictEqual(rules.bashPrefix('FOO=1 git push origin x && echo'), 'git push');
  assert.strictEqual(rules.bashPrefix('ls -la'), 'ls');
  assert.strictEqual(rules.bashPrefix('$(evil)'), null);
  assert.strictEqual(rules.hintFor('Bash', { command: 'npm run lint' }), 'Bash(npm run:*)');
  assert.strictEqual(rules.hintFor('Bash', { command: 'x' }, [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm run lint:*' }] }]), 'Bash(npm run lint:*)');
  assert.strictEqual(rules.hintFor('WebFetch', { url: 'https://docs.example.com/a' }), 'WebFetch(domain:docs.example.com)');
  assert.ok(rules.isCorrection("Don't use var, use const instead."));
  assert.ok(!rules.isCorrection('Add a login page.'));
  assert.strictEqual(rules.lineFrom('no, always run the linter first'), '- Always run the linter first.');

  const dir = path.join(tmp, 'rules');
  repo(dir);
  const s = store.create({ cwd: dir, title: 'r' });
  const ap = (state, cmd) => ({ kind: 'approval', state, ruleHint: rules.hintFor('Bash', { command: cmd }), detail: { kind: 'command', text: cmd }, summary: `Run ${cmd}` });
  s.transcript.push({ kind: 'user', text: 'Build the thing.' }, ap('denied', 'docker push img'), ap('denied', 'docker push img:2'), ap('allowed', 'npm test'), ap('allowed', 'npm test -- a'), ap('always', 'npm test -- b'), ap('allowed', 'rm -rf dist'), ap('allowed', 'rm -rf dist'), ap('allowed', 'rm -rf dist'), { kind: 'user', text: "Don't edit the generated files in dist/." });
  const all = await rules.suggest({ sessions: [s] });
  const by = (k) => all.filter((x) => x.kind === k);
  assert.deepStrictEqual(by('deny').map((x) => x.rule), ['Bash(docker push:*)']);
  assert.deepStrictEqual(by('allow').map((x) => x.rule), ['Bash(npm test:*)'], 'never suggests allowing rm');
  assert.strictEqual(by('claudeMd')[0].line, "- Don't edit the generated files in dist/.");
  const top = await rules.topOf(s);
  const r1 = rules.apply({ kind: 'allow', rule: 'Bash(npm test:*)', top, scope: 'local' });
  assert.ok(r1.saved);
  assert.deepStrictEqual(claudeconfig.read('project', top).files.local.permissions.allow, ['Bash(npm test:*)']);
  assert.strictEqual(rules.apply({ kind: 'allow', rule: 'Bash(npm test:*)', top, scope: 'local' }).saved, false, 'already there');
  rules.apply({ kind: 'deny', rule: 'Bash(npm test:*)', top, scope: 'local' });
  const p = claudeconfig.read('project', top).files.local.permissions;
  assert.deepStrictEqual([p.allow, p.deny], [[], ['Bash(npm test:*)']], 'moving a rule removes it from the other list');
  rules.apply({ kind: 'claudeMd', line: by('claudeMd')[0].line, top, scope: 'project' });
  assert.ok(fs.readFileSync(path.join(top, 'CLAUDE.md'), 'utf8').includes("- Don't edit the generated files in dist/."));
  assert.throws(() => rules.apply({ kind: 'allow', rule: 'Bash(x\ny)', top }), /not a permission rule/);
  const left = await rules.suggest({ sessions: [s] });
  assert.ok(!left.some((x) => x.kind === 'claudeMd'), 'a line CLAUDE.md has is not suggested again');
  rules.dismiss(left.find((x) => x.kind === 'deny') ? left.find((x) => x.kind === 'deny').key : 'none');
  assert.ok(!(await rules.suggest({ sessions: [s] })).some((x) => x.kind === 'deny'), 'dismissed (or saved) is gone');
  // The approval card made by the runner carries its hint.
  const t = store.create({ cwd: dir, title: 'hint' });
  runner.send(t.id, 'askbash:npm run build');
  const card = await until(() => t.transcript.find((x) => x.kind === 'approval'));
  assert.strictEqual(card.ruleHint, 'Bash(npm run:*)');
  runner.answer(t.id, card.id, 'deny');
  await done(t);
});

/* ---------- share links ---------- */
test('share: hashed tokens, redacted copy, expiry and revoke', async () => {
  share._reset();
  const s = store.create({ title: `secret ${AWS}` });
  s.transcript.push({ kind: 'user', text: `use ${AWS}`, at: Date.now() }, { kind: 'assistant', text: 'ok' }, { kind: 'approval', state: 'denied', summary: 'Run x' });
  assert.throws(() => share.create(s, { expires: '1y' }), /how long/);
  const l = share.create(s, { expires: '1h', label: 'for Sam' });
  assert.ok(/^[A-Za-z0-9_-]{32}$/.test(l.token));
  const file = fs.readFileSync(path.join(config.get('dataDir'), 'shares.json'), 'utf8');
  assert.ok(!file.includes(l.token), 'only the hash is stored');
  const x = share.find(l.token);
  assert.ok(x);
  const d = await share.data(x);
  assert.ok(!JSON.stringify(d).includes(AWS));
  assert.deepStrictEqual(d.items.map((i) => i.kind), ['user', 'assistant', 'note']);
  assert.strictEqual(d.diff, undefined);
  assert.strictEqual(share.list(s.id)[0].views, 1);
  assert.strictEqual(share.find('x'.repeat(32)), null);
  x.exp = Date.now() - 1;
  assert.strictEqual(share.find(l.token), null, 'expired');
  const l2 = share.create(s, { expires: '24h' });
  share.revoke(l2.id);
  assert.strictEqual(share.find(l2.token), null, 'revoked');
  const l3 = share.create(s, { expires: '24h' });
  share.removed(s.id);
  assert.strictEqual(share.find(l3.token), null, 'deleting the chat ends its links');
});

/* ---------- HTTP ---------- */
test('HTTP: /act and /share without a login, push, playbooks, report, rules, waiting chats, diff comments', async () => {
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
  process.env.IDE_PASSWORD = 'correct horse battery';
  try {
    // Logged out: the API refuses, the token links work.
    assert.strictEqual((await get('report')).status, 401);
    const dir = path.join(tmp, 'http');
    repo(dir);
    const s = store.create({ cwd: dir, title: 'web' });
    runner.send(s.id, 'askbash:npm run deploy');
    const card = await until(() => s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending'));
    const t = actions.mint(s, card);
    const page = await fetch(`${base}/act/${t.allow}`);
    assert.strictEqual(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('Allow this request?'));
    assert.ok(html.includes('<pre>npm run deploy</pre>'), 'the page shows the exact command');
    assert.strictEqual(card.state, 'pending', 'opening the link does not answer');
    const did = await fetch(`${base}/act/${t.allow}`, { method: 'POST', headers: { Accept: 'application/json' } });
    assert.strictEqual(did.status, 200);
    assert.strictEqual(did.headers.get('access-control-allow-origin'), '*');
    assert.deepStrictEqual(await did.json(), { ok: true, decision: 'allow' });
    assert.strictEqual(card.state, 'allowed');
    const spent = await fetch(`${base}/act/${t.deny}`, { method: 'POST', headers: { Accept: 'application/json' } });
    assert.strictEqual(spent.status, 410, 'both links are spent');
    assert.strictEqual((await spent.json()).ok, false);
    await done(s);
    const l = share.create(s, { expires: '1h', includeDiff: true });
    const sp = await fetch(`${base}${l.path}`);
    assert.strictEqual(sp.status, 200);
    assert.ok(/script-src 'self'/.test(sp.headers.get('content-security-policy')));
    const sd = await (await fetch(`${base}${l.path}/data`)).json();
    assert.strictEqual(sd.number, s.number);
    assert.ok(sd.diff, 'the diff is included when asked');
    assert.strictEqual((await fetch(`${base}/share/${'a'.repeat(32)}/data`)).status, 404);
    for (const f of ['/share.js', '/share.css', '/sw.js', '/icon-192.png']) assert.strictEqual((await fetch(base + f)).status, 200, f);
    assert.strictEqual((await fetch(base + '/features5.js', { redirect: 'manual' })).status, 302, 'the app itself still needs a login');
  } finally {
    delete process.env.IDE_PASSWORD;
  }
  try {
    const p = await get('push');
    assert.ok(p.body.publicKey);
    const pb = await post('playbooks', { name: 'Two', steps: [{ kind: 'message', text: 'plain {task}' }, { kind: 'pr', when: 'you' }] });
    assert.strictEqual(pb.status, 200);
    assert.ok((await get('playbooks')).body.playbooks.some((b) => b.name === 'Two'));
    const dir = path.join(tmp, 'http2');
    repo(dir);
    const made = await post('sessions', { cwd: dir, text: '', playbook: { id: pb.body.playbook.id, task: 'go' } });
    assert.strictEqual(made.status, 201);
    const c = store.get(made.body.id);
    await until(() => c.transcript.some((t) => t.kind === 'user' && t.text === 'plain go'));
    assert.strictEqual(followups.list(c)[0].kind, 'pr');
    await done(c);
    // A chat that waits: refused messages, then Start now.
    const w = await post('sessions', { cwd: dir, text: 'plain waited', after: { id: c.id, when: 'done' } });
    assert.strictEqual(w.status, 201);
    assert.ok(store.get(w.body.id).waitFor);
    assert.strictEqual((await post(`sessions/${w.body.id}/message`, { text: 'hi' })).status, 409);
    assert.strictEqual((await post(`sessions/${w.body.id}/waitfor`, { action: 'start' })).status, 200);
    await until(() => store.get(w.body.id).transcript.some((t) => t.kind === 'user' && t.text === 'plain waited'));
    await done(store.get(w.body.id));
    // Diff comments go out as one message.
    assert.strictEqual((await post(`sessions/${c.id}/diffnotes`, { action: 'add', file: 'a.js', line: 2, text: 'Plain fix this.' })).status, 200);
    const sent = await post(`sessions/${c.id}/diffnotes`, { action: 'send' });
    assert.ok(sent.body.sent || sent.body.queued, JSON.stringify(sent.body));
    await until(() => c.transcript.some((t) => t.kind === 'user' && /left a comment/.test(t.text)));
    assert.deepStrictEqual(c.diffNotes, []);
    runner.stop(c.id); // the fake asks for an approval
    await done(c);
    const rp = await get('report?days=7');
    assert.ok(rp.body.all.chats >= 2);
    const ru = await get('rules');
    assert.ok(Array.isArray(ru.body.suggestions));
    assert.strictEqual((await post('rules', { action: 'apply', kind: 'allow', rule: 'Bash(ls:*)', scope: 'local', sid: 'nope' })).status, 404, 'the repository comes from a chat');
    const sh = await post(`sessions/${c.id}/share`, { action: 'create', expires: '1h' });
    assert.ok(sh.body.share.path.startsWith('/share/'));
    assert.strictEqual((await get('shares')).body.shares.length >= 1, true);
    assert.strictEqual((await post(`sessions/${c.id}/share`, { action: 'revoke', id: sh.body.share.id })).status, 200);
    const bad = await post(`sessions/${c.id}/shot`, { action: 'auto', on: true, port: 80 });
    assert.ok(bad.status >= 400 && /port/.test(bad.body.error), JSON.stringify(bad));
  } finally {
    server.close();
  }
});

/* ---------- review fixes ---------- */
test('review fixes: no broad allow rules, interrupted judge, push hash, read-only one tap', () => {
  assert.strictEqual(rules.bashPrefix('git'), null, 'bare git would allow every git command');
  assert.strictEqual(rules.bashPrefix('python -c "x"'), null);
  assert.strictEqual(rules.bashPrefix('npm test'), 'npm test');
  const st = store.load();
  st.judges = { ...(st.judges || {}), gone: { state: 'running', at: Date.now() - 1000, model: 'x' } };
  const j = judge.get('gone');
  assert.strictEqual(j.state, 'error');
  assert.ok(/interrupted/.test(j.error));
  assert.strictEqual(webpush.endpointHash('https://push.example/abc').length, 32);
  assert.strictEqual(actions.confirmFirst({ tool: 'Bash' }), true);
  assert.strictEqual(actions.confirmFirst({ tool: 'Read' }), false);
  assert.ok(actions.detailOf({ detail: { kind: 'command', text: `deploy ${AWS}` } }).startsWith('deploy '));
  assert.ok(!actions.detailOf({ detail: { kind: 'command', text: `deploy ${AWS}` } }).includes(AWS), 'redacted');
});

test('review fixes: rules never suggest allowing an interpreter', async () => {
  const dir = path.join(tmp, 'broad');
  repo(dir);
  const s = store.create({ cwd: dir, title: 'broad' });
  for (let i = 0; i < 4; i++) s.transcript.push({ kind: 'approval', id: `b${i}`, tool: 'Bash', ruleHint: 'Bash(node:*)', state: 'allowed', detail: { kind: 'command', text: `node -e ${i}` }, summary: 'x' });
  for (let i = 0; i < 4; i++) s.transcript.push({ kind: 'approval', id: `c${i}`, tool: 'Bash', ruleHint: 'Bash(ls:*)', state: 'allowed', detail: { kind: 'command', text: `ls ${i}` }, summary: 'x' });
  const out = (await rules.suggest({ sessions: [s] })).filter((x) => x.kind === 'allow');
  assert.ok(!out.some((x) => x.rule === 'Bash(node:*)'));
  assert.ok(out.some((x) => x.rule === 'Bash(ls:*)'));
});
