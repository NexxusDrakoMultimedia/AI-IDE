'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-r4-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.FAKE_ARGS_FILE = path.join(tmp, 'args.jsonl');
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');

const store = require('../lib/store');
const runner = require('../lib/runner');
const snapshot = require('../lib/snapshot');
const spend = require('../lib/spend');
const config = require('../lib/config');
const claudeconfig = require('../lib/claudeconfig');
const P = require('../lib/parse');
const preview = require('../lib/preview');

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
};
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
function repo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: dir, env: ENV }).toString();
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return g;
}
const lastArgs = () => JSON.parse(fs.readFileSync(process.env.FAKE_ARGS_FILE, 'utf8').trim().split('\n').pop());
const done = (s) => until(() => s.status !== 'working' && !runner.isRunning(s.id));

test('snapshots: take, change, restore puts files back and removes new ones, without touching HEAD or the index', async () => {
  const dir = path.join(tmp, 'snap');
  const g = repo(dir);
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\nTWO\n');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'keep me');
  g('add', 'a.js'); // staged change must survive the snapshot
  const statusBefore = g('status', '--porcelain');
  const snap = await snapshot.take(dir, 't');
  assert.ok(snap.commit && snap.tree);
  assert.strictEqual(g('status', '--porcelain'), statusBefore, 'taking a snapshot changes nothing');
  assert.ok(g('for-each-ref', 'refs/ide/snapshots').includes(snap.commit));
  fs.writeFileSync(path.join(dir, 'a.js'), 'changed\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
  fs.rmSync(path.join(dir, 'untracked.txt'));
  const ch = await snapshot.changes(snap);
  assert.deepStrictEqual(ch.files.map((f) => [f.path, f.status]).sort(), [['a.js', 'modified'], ['new.txt', 'added'], ['untracked.txt', 'deleted']]);
  const r = await snapshot.restore(snap);
  assert.deepStrictEqual(r.removed, ['new.txt']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), 'one\nTWO\n');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'untracked.txt'), 'utf8'), 'keep me');
  assert.ok(!fs.existsSync(path.join(dir, 'new.txt')));
  await snapshot.release([snap]);
  assert.ok(!g('for-each-ref', 'refs/ide/snapshots').includes(snap.commit));
});

test('snapshots: restore moves the branch back over local commits but refuses pushed ones', async () => {
  const dir = path.join(tmp, 'snap2');
  const g = repo(dir);
  const snap = await snapshot.take(dir, 't');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  g('add', '.');
  g('commit', '-qm', 'two');
  const head = g('rev-parse', 'HEAD').trim();
  const r = await snapshot.restore(snap);
  assert.strictEqual(r.movedFrom, head);
  assert.strictEqual(g('rev-parse', 'HEAD').trim(), snap.head);
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')));
  // pushed: make a remote-tracking ref containing the new commit
  g('reset', '-q', '--hard', head);
  g('update-ref', 'refs/remotes/origin/main', head);
  await assert.rejects(snapshot.restore(snap), /already pushed/);
});

test('snapshots: a pushed commit in the middle is refused, not only the newest', async () => {
  const dir = path.join(tmp, 'snap3');
  const g = repo(dir);
  const snap = await snapshot.take(dir, 't');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
  g('add', '.');
  g('commit', '-qm', 'two');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c');
  g('add', '.');
  g('commit', '-qm', 'three (local)');
  await assert.rejects(snapshot.restore(snap), /already pushed/);
  assert.ok(fs.existsSync(path.join(dir, 'c.txt')), 'nothing changed');
});

test('snapshots: files ignored when the snapshot was taken survive, even if the turn edited .gitignore', async () => {
  const dir = path.join(tmp, 'snapign');
  const g = repo(dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\nbuild/\n');
  g('add', '.');
  g('commit', '-qm', 'ignore');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1');
  const snap = await snapshot.take(dir, 't');
  // The turn stops ignoring .env and adds build output plus a real new file.
  fs.writeFileSync(path.join(dir, '.gitignore'), 'build/\n');
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'out.js'), 'x');
  fs.writeFileSync(path.join(dir, 'made.txt'), 'm');
  const ch = await snapshot.changes(snap);
  assert.deepStrictEqual(ch.files.map((f) => f.path).sort(), ['.gitignore', 'made.txt']);
  const p = await snapshot.plan(snap);
  assert.deepStrictEqual(p.removed, ['made.txt']);
  await snapshot.restore(snap);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SECRET=1', 'an ignored file is never deleted');
  assert.ok(fs.existsSync(path.join(dir, 'build', 'out.js')));
  assert.ok(!fs.existsSync(path.join(dir, 'made.txt')));
  assert.strictEqual(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), '.env\nbuild/\n');
});

test('snapshots: odd file names (" b/", spaces, non-ASCII) diff and restore by their real names', async () => {
  const dir = path.join(tmp, 'snapnames');
  const g = repo(dir);
  fs.mkdirSync(path.join(dir, 'plan b'));
  fs.writeFileSync(path.join(dir, 'plan b', 'a b.txt'), 'old\n');
  fs.writeFileSync(path.join(dir, 'café ü.txt'), 'old\n');
  g('add', '.');
  g('commit', '-qm', 'names');
  const snap = await snapshot.take(dir, 't');
  fs.writeFileSync(path.join(dir, 'plan b', 'a b.txt'), 'new\n');
  fs.writeFileSync(path.join(dir, 'café ü.txt'), 'new\n');
  fs.writeFileSync(path.join(dir, 'x b'), 'n\n');
  const { files } = await snapshot.changes(snap);
  const by = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['café ü.txt', 'plan b/a b.txt', 'x b']);
  assert.strictEqual(by['plan b/a b.txt'].hunks.length, 1);
  assert.match(by['café ü.txt'].hunks[0].lines.join('\n'), /\+new/);
  await snapshot.revertFile(snap, 'café ü.txt');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'café ü.txt'), 'utf8'), 'old\n');
  await snapshot.restore(snap);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'plan b', 'a b.txt'), 'utf8'), 'old\n');
  assert.ok(!fs.existsSync(path.join(dir, 'x b')));
});

test('snapshots: a nested repository the turn created is left alone and reported; within limits the rewind', async () => {
  const dir = path.join(tmp, 'snapnest');
  const g = repo(dir);
  fs.mkdirSync(path.join(dir, 'app'));
  fs.writeFileSync(path.join(dir, 'app', 'x.txt'), 'x\n');
  g('add', '.');
  g('commit', '-qm', 'app');
  const snap = await snapshot.take(dir, 't');
  const inner = path.join(dir, 'app', 'inner');
  repo(inner);
  fs.writeFileSync(path.join(dir, 'app', 'new.txt'), 'n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'o');
  const p = await snapshot.plan(snap, { within: 'app' });
  assert.ok(!p.removed.includes('outside.txt'), 'outside the chat folder is not touched');
  const r = await snapshot.restore(snap, { within: 'app' });
  assert.ok(r.removed.includes('app/new.txt'));
  assert.deepStrictEqual(r.skipped, ['app/inner']);
  assert.ok(fs.existsSync(path.join(inner, 'a.js')), 'the nested repository is not deleted');
  assert.ok(fs.existsSync(path.join(dir, 'outside.txt')));
});

test('review: revert one hunk, then a whole new file', async () => {
  const dir = path.join(tmp, 'rev');
  repo(dir);
  const snap = await snapshot.take(dir, 't');
  const lines = fs.readFileSync(path.join(dir, 'a.js'), 'utf8').split('\n');
  lines[0] = 'ONE';
  lines[9] = 'TEN';
  fs.writeFileSync(path.join(dir, 'a.js'), lines.join('\n'));
  fs.writeFileSync(path.join(dir, 'n.txt'), 'x\n');
  let { files } = await snapshot.changes(snap);
  const a = files.find((f) => f.path === 'a.js');
  assert.strictEqual(a.hunks.length, 2);
  await assert.rejects(snapshot.revertHunk(snap, 'a.js', 0, 'wrong header'), /changed since/);
  await snapshot.revertHunk(snap, 'a.js', 1, a.hunks[1].header);
  const now = fs.readFileSync(path.join(dir, 'a.js'), 'utf8');
  assert.match(now, /^ONE\n/);
  assert.match(now, /\nten\n$/);
  await snapshot.revertFile(snap, 'n.txt');
  assert.ok(!fs.existsSync(path.join(dir, 'n.txt')));
  ({ files } = await snapshot.changes(snap));
  assert.deepStrictEqual(files.map((f) => f.path), ['a.js']);
});

test('a folder that is not a git repository is skipped, not an error', async () => {
  const dir = path.join(tmp, 'plain');
  fs.mkdirSync(dir);
  const r = await snapshot.take(dir, 't');
  assert.ok(r.skipped);
});

test('rewind: files and conversation go back, and the next turn branches Claude’s conversation', async () => {
  const dir = path.join(tmp, 'rw');
  repo(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'edit:f.txt=A');
  await done(s);
  runner.send(s.id, 'edit:f.txt=B');
  await done(s);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'B\n');
  const users = s.transcript.filter((t) => t.kind === 'user');
  assert.ok(users[0].snapshot && users[1].snapshot, 'a snapshot before each turn');
  assert.strictEqual(s.baseSnapshot.commit, users[0].snapshot.commit);
  assert.strictEqual(users[1].sessionBefore, 'fake-session');
  assert.ok(users[1].resumeAt);
  // conversation only leaves the file alone
  const r = await runner.rewind(s.id, users[1].id, { files: true, conversation: true });
  assert.strictEqual(r.text, 'edit:f.txt=B');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'A\n');
  assert.strictEqual(s.transcript.filter((t) => t.kind === 'user').length, 1);
  assert.match(s.transcript[s.transcript.length - 1].text, /Rewound/);
  assert.strictEqual(s.claudeSessionId, 'fake-session');
  assert.ok(s.forkPending);
  runner.send(s.id, 'plain again');
  await done(s);
  const args = lastArgs();
  assert.ok(args.includes('--fork-session'));
  assert.strictEqual(args[args.indexOf('--resume-session-at') + 1], users[1].resumeAt);
  // the first message: files back to before the chat, conversation untouched
  await runner.rewind(s.id, users[0].id, { files: true, conversation: false });
  assert.ok(!fs.existsSync(path.join(dir, 'f.txt')));
  assert.strictEqual(s.transcript.filter((t) => t.kind === 'user').length, 2);
  await assert.rejects(runner.rewind(s.id, 'nope', {}), /no longer/);
});

test('rewind is refused while a turn runs', async () => {
  const dir = path.join(tmp, 'rw2');
  repo(dir);
  const s = store.create({ cwd: dir });
  process.env.FAKE_DELAY = '500';
  runner.send(s.id, 'plain slow');
  const u = s.transcript.find((t) => t.kind === 'user');
  await assert.rejects(runner.rewind(s.id, u.id, {}), /working/);
  await done(s);
  // Files can't be rewound while another chat works in the same repository.
  const other = store.create({ cwd: dir });
  runner.send(other.id, 'plain slow');
  await assert.rejects(runner.rewind(s.id, u.id, { files: true, conversation: false }), /is working in this repository/);
  assert.match((await runner.rewindPreview(s.id, u.id)).busy, /working in this repository/);
  await done(other);
  delete process.env.FAKE_DELAY;
});

test('per-chat mode, model and effort reach the CLI', async () => {
  const dir = path.join(tmp, 'prefs');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  s.prefs = { mode: 'plan', model: 'claude-test-model', effort: 'high' };
  runner.send(s.id, 'plain hi');
  await done(s);
  const a = lastArgs();
  assert.strictEqual(a[a.indexOf('--permission-mode') + 1], 'plan');
  assert.strictEqual(a[a.indexOf('--model') + 1], 'claude-test-model');
  assert.strictEqual(a[a.indexOf('--effort') + 1], 'high');
});

test('plan approval: approving switches the chat out of plan mode', async () => {
  const dir = path.join(tmp, 'plan');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  s.prefs = { mode: 'plan' };
  runner.send(s.id, 'makeplan');
  const ap = await until(() => s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending'));
  assert.strictEqual(ap.tool, 'ExitPlanMode');
  assert.ok(ap.canAlways, 'offers approve-and-accept-edits');
  runner.answer(s.id, ap.id, 'always');
  await done(s);
  assert.strictEqual(s.prefs.mode, 'acceptEdits');
});

test('to-do list and subagent cards come from the stream; dev-server ports are noticed', async () => {
  const dir = path.join(tmp, 'todo');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'todos please');
  await done(s);
  assert.deepStrictEqual(s.todos.map((t) => t.status), ['completed', 'in_progress', 'pending']);
  runner.send(s.id, 'run a subagent');
  await done(s);
  const ag = s.transcript.find((t) => t.kind === 'agent');
  assert.ok(ag, 'agent card');
  assert.strictEqual(ag.description, 'Find the config');
  assert.strictEqual(ag.type, 'Explore');
  assert.strictEqual(ag.status, 'done');
  assert.ok(ag.steps.length >= 1, 'subagent tool calls are nested');
  assert.match(ag.summary || ag.text, /lib\/config\.js/);
  assert.ok(!s.transcript.some((t) => t.kind === 'steps' && t.items.some((x) => /Grep/.test(x))), 'subagent steps are not shown as the main chat’s');
  assert.deepStrictEqual(s.previewPorts, [5173]);
});

test('parse helpers: ports and to-do tools', () => {
  assert.deepStrictEqual(P.findPorts('Local: http://localhost:5173/ and http://127.0.0.1:3000 and http://0.0.0.0:80 and :99999'), [5173, 3000]);
  let todos = P.applyTodoTool([], 'TaskCreate', { subject: 'A' });
  todos = P.applyTodoTool(todos, 'TaskCreate', { subject: 'B' });
  assert.strictEqual(todos.length, 2);
  todos[0].id = '1';
  todos = P.applyTodoTool(todos, 'TaskUpdate', { taskId: '1', status: 'completed' });
  assert.strictEqual(todos[0].status, 'completed');
  todos = P.applyTodoTool(todos, 'TaskUpdate', { taskId: '1', status: 'deleted' });
  assert.strictEqual(todos.length, 1);
});

test('stream edge cases: failed TaskCreate, background agents, ports only from Bash, bad to-dos', () => {
  const s = store.create({ cwd: tmp });
  const ev = (type, content, extra = {}) => runner.handleEvent(s, { type, message: { role: type, content }, ...extra }, () => {}, () => {}, {});
  const use = (id, name, input) => ev('assistant', [{ type: 'tool_use', id, name, input }]);
  const result = (id, text, is_error = false) => ev('user', [{ type: 'tool_result', tool_use_id: id, content: text, is_error }]);
  use('t1', 'TaskCreate', { subject: 'Good' });
  result('t1', 'Task #7 created');
  use('t2', 'TaskCreate', { subject: 'Refused' });
  result('t2', 'Permission denied', true);
  use('t3', 'TaskCreate', { subject: 'No number' });
  result('t3', 'ok');
  assert.deepStrictEqual(s.todos.map((t) => [t.id, t.content]), [['7', 'Good'], ['local-t3', 'No number']]);
  use('a1', 'Agent', { description: 'Bg', prompt: 'go', run_in_background: true });
  result('a1', 'Async agent launched successfully. agentId: x');
  assert.strictEqual(s.transcript.find((t) => t.id === 'a1').status, 'running', 'a launched background agent is still running');
  runner.handleEvent(s, { type: 'system', subtype: 'task_notification', tool_use_id: 'a1', status: 'completed', summary: 'done' }, () => {}, () => {}, {});
  assert.strictEqual(s.transcript.find((t) => t.id === 'a1').status, 'done');
  use('r1', 'Read', { file_path: 'x' });
  result('r1', 'DATABASE_URL=postgres://localhost:5432/x and http://localhost:8080');
  assert.ok(!(s.previewPorts || []).length, 'ports in a file that was read are not dev servers');
  use('b1', 'Bash', { command: 'npm run dev' });
  result('b1', 'ready on http://localhost:5173 (db on localhost:5432)');
  assert.deepStrictEqual(s.previewPorts, [5173]);
  assert.doesNotThrow(() => use('w1', 'TodoWrite', { todos: [null, { content: 'ok', status: 'done' }, 3] }));
  assert.deepStrictEqual(s.todos.map((t) => [t.content, t.status]), [['ok', 'completed']]);
});

test('fork keeps the chat’s mode and model, and rewinding a fork’s first message still branches', async () => {
  const dir = path.join(tmp, 'forkrw');
  repo(dir);
  const src = store.create({ cwd: dir });
  src.prefs = { mode: 'plan', model: 'sonnet', effort: null };
  runner.send(src.id, 'plain one');
  await done(src);
  const f = runner.fork(src.id);
  assert.deepStrictEqual(f.prefs, src.prefs);
  assert.strictEqual(f.lastMessageUuid, src.lastMessageUuid);
  runner.send(f.id, 'plain in the fork');
  await done(f);
  const first = f.transcript.filter((t) => t.kind === 'user').pop();
  assert.ok(first.forkPendingBefore);
  await runner.rewind(f.id, first.id, { files: false, conversation: true });
  assert.ok(f.forkPending, 'the next turn forks again instead of writing into the original chat’s conversation');
  assert.strictEqual(f.forkAt, src.lastMessageUuid);
});

test('plan approval “always” takes the mode the CLI suggested, but never one the IDE does not offer', async () => {
  for (const [mode, want] of [['default', 'default'], ['bypassPermissions', 'acceptEdits']]) {
    const s = store.create({ cwd: tmp });
    s.prefs = { mode: 'plan' };
    runner.send(s.id, `makeplan:${mode}`);
    const ap = await until(() => s.transcript.find((t) => t.kind === 'approval' && t.state === 'pending'));
    runner.answer(s.id, ap.id, 'always');
    await done(s);
    assert.strictEqual(s.prefs.mode, want, mode);
  }
});

test('spend log: per-day summary and the daily budget', () => {
  const events = [];
  spend.onEvent((e) => events.push(e));
  config.update({ dailyBudgetUsd: 1, dailyBudgetStop: true });
  const s = store.create({ cwd: tmp, title: 'Spender' });
  const base = spend.today();
  spend.record({ session: s, kind: 'chat', usd: 0.4 });
  spend.record({ session: s, kind: 'miner', usd: 0.1 });
  assert.ok(Math.abs(spend.today() - base - 0.5) < 1e-9);
  const sum = spend.summary(7);
  assert.strictEqual(sum.days.length, 7);
  const day = sum.days[sum.days.length - 1];
  assert.ok(day.miner >= 0.1);
  assert.ok(sum.chats.find((c) => c.id === s.id && Math.abs(c.usd - 0.5) < 1e-9));
  if (base < 1) {
    spend.record({ session: s, kind: 'commit', usd: 0.6 });
    assert.ok(events.some((e) => e.type === 'budget'), 'crossing the budget raises an event');
  }
  assert.ok(spend.overBudget());
  assert.throws(() => runner.send(s.id, 'plain'), /daily budget/);
  config.update({ dailyBudgetUsd: 0, dailyBudgetStop: false });
  assert.strictEqual(spend.overBudget(), null);
});

test('Claude Code files: permissions and hooks are merged into settings.json with a backup', () => {
  const home = process.env.CLAUDE_CONFIG_DIR;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'keep-me', permissions: { allow: ['Read'] } }));
  let d = claudeconfig.read('user');
  assert.deepStrictEqual(d.files.settings.permissions.allow, ['Read']);
  claudeconfig.writeSettings('user', null, 'settings', { permissions: { allow: ['Bash(npm test:*)'], deny: ['Bash(rm:*)'], ask: [], additionalDirectories: [], defaultMode: 'acceptEdits' } });
  claudeconfig.writeSettings('user', null, 'settings', { hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo hi' }] }] } });
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
  assert.strictEqual(saved.model, 'keep-me', 'other keys are kept');
  assert.deepStrictEqual(saved.permissions.allow, ['Bash(npm test:*)']);
  assert.strictEqual(saved.permissions.defaultMode, 'acceptEdits');
  assert.strictEqual(saved.hooks.PostToolUse[0].hooks[0].command, 'echo hi');
  assert.ok(fs.existsSync(claudeconfig.backupOf(path.join(home, 'settings.json'))), 'a backup in the data folder');
  assert.ok(!fs.existsSync(path.join(home, 'settings.json.bak')), 'not next to the file');
  // A symlinked settings file stays a symlink.
  const real = path.join(tmp, 'dotfiles-settings.json');
  fs.renameSync(path.join(home, 'settings.json'), real);
  fs.symlinkSync(real, path.join(home, 'settings.json'));
  claudeconfig.writeSettings('user', null, 'settings', { permissions: { allow: ['Read'], deny: [], ask: [], additionalDirectories: [], defaultMode: 'default' } });
  assert.ok(fs.lstatSync(path.join(home, 'settings.json')).isSymbolicLink());
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(real, 'utf8')).permissions.allow, ['Read']);
  assert.throws(() => claudeconfig.writeSettings('user', null, 'settings', { hooks: { 'not an event': [] } }));
  assert.throws(() => claudeconfig.writeSettings('user', null, 'settings', { permissions: { allow: ['ok', 5] } }));
  claudeconfig.writeClaudeMd('user', null, '# Be brief\n');
  d = claudeconfig.read('user');
  assert.strictEqual(d.files.claudeMd.text, '# Be brief\n');
  const proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  d = claudeconfig.read('project', proj);
  assert.ok(d.files.local, 'project scope has settings.local.json');
  claudeconfig.writeSettings('project', proj, 'local', { permissions: { allow: ['Edit(src/**)'] } });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'settings.local.json'), 'utf8')).permissions.allow, ['Edit(src/**)']);
});

test('preview proxy: needs the IDE login, forwards to the chosen port without IDE cookies', async () => {
  assert.strictEqual(preview.stripCookies('ide_auth=x; a=1; ide_preview=3000; b=2'), 'a=1; b=2');
  assert.ok(preview.validPort(5173));
  assert.ok(!preview.validPort(80));
  assert.ok(!preview.validPort(70000));
  let seen = null;
  const app = http.createServer((req, res) => {
    seen = req.headers;
    res.writeHead(200, { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'", 'Set-Cookie': ['ide_auth=evil; Path=/', 'app=2; Path=/', 'ide_preview=4317'] });
    res.end('hello from the app');
  });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const appPort = app.address().port;
  const proxy = http.createServer(preview.handle);
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const get = (cookie) => new Promise((resolve) => http.get({ host: '127.0.0.1', port: proxy.address().port, path: '/x', headers: { cookie } }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  }));
  // No password set: the proxy refuses everything.
  const r = await get(`ide_preview=${appPort}`);
  assert.strictEqual(r.status, 401);
  assert.strictEqual(seen, null);
  // Logged in: forwarded, without the IDE's cookies, and the app cannot set them.
  const auth = require('../lib/auth');
  process.env.IDE_PASSWORD = 'pw';
  try {
    const token = auth.newLogin('test');
    assert.strictEqual((await get(`ide_preview=${appPort}`)).status, 401, 'a password alone is not a login');
    const ok = await get(`ide_auth=${token}; ide_preview=${appPort}; app=1`);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body, 'hello from the app');
    assert.strictEqual(seen.cookie, 'app=1');
    assert.strictEqual(seen.host, `127.0.0.1:${appPort}`);
    assert.ok(!ok.headers['x-frame-options']);
    assert.ok(!/frame-ancestors/.test(ok.headers['content-security-policy']));
    assert.deepStrictEqual(ok.headers['set-cookie'], ['app=2; Path=/']);
  } finally {
    delete process.env.IDE_PASSWORD;
  }
  assert.strictEqual(preview.rewriteLocation(`http://localhost:${5173}/a?b`, 5173), '/a?b');
  assert.strictEqual(preview.rewriteLocation('http://localhost:5173', 5173), '/');
  assert.strictEqual(preview.rewriteLocation('http://localhost:51730/x', 5173), 'http://localhost:51730/x', 'only the exact port');
  app.close();
  proxy.close();
});

test('HTTP: prefs, tags, archive, changes, revert, rewind and spend endpoints', async () => {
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
    const dir = path.join(tmp, 'http');
    repo(dir);
    const s = store.create({ cwd: dir });
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { mode: 'acceptEdits', model: 'sonnet', effort: 'low' })).status, 200);
    assert.deepStrictEqual(s.prefs, { mode: 'acceptEdits', model: 'sonnet', effort: 'low' });
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { mode: 'bypassPermissions' })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { model: 'rm -rf /' })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { effort: 'huge' })).status, 400);
    assert.strictEqual((await post(`sessions/${s.id}/prefs`, { mode: '', model: '', effort: '' })).status, 200);
    assert.deepStrictEqual(s.prefs, { mode: null, model: null, effort: null });

    await post(`sessions/${s.id}/patch`, { tags: [' Bug ', 'bug', 'ui', ''] });
    assert.deepStrictEqual(s.tags, ['bug', 'ui']);
    await post(`sessions/${s.id}/patch`, { archived: true });
    assert.ok(s.archived && s.archivedAt);

    assert.strictEqual((await get(`sessions/${s.id}/changes?since=base`)).status, 400, 'nothing to review before the first turn');
    runner.send(s.id, 'edit:g.txt=G');
    await done(s);
    fs.writeFileSync(path.join(dir, 'a.js'), 'changed\n');
    const ch = await get(`sessions/${s.id}/changes?since=base`);
    assert.strictEqual(ch.status, 200);
    assert.deepStrictEqual(ch.body.files.map((f) => f.path).sort(), ['a.js', 'g.txt']);
    assert.strictEqual(ch.body.points.length, 1);
    assert.strictEqual((await post(`sessions/${s.id}/revert`, { since: 'base', file: 'a.js' })).status, 200);
    assert.match(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), /^one\n/);
    assert.match((await post(`sessions/${s.id}/revert`, { since: 'base', file: '../etc/passwd' })).body.error, /no changes/, 'only files in the diff can be reverted');

    const u = s.transcript.find((t) => t.kind === 'user');
    const pv = await get(`sessions/${s.id}/rewind-preview?itemId=${u.id}`);
    assert.strictEqual(pv.status, 200);
    assert.deepStrictEqual(pv.body.removed, ['g.txt']);
    assert.ok(fs.existsSync(path.join(dir, 'g.txt')), 'the preview changes nothing');
    const rw = await post(`sessions/${s.id}/rewind`, { itemId: u.id, files: true, conversation: true });
    assert.strictEqual(rw.status, 200);
    assert.strictEqual(rw.body.text, 'edit:g.txt=G');
    assert.ok(!fs.existsSync(path.join(dir, 'g.txt')));

    // MCP listing starts servers, so it is POST only.
    assert.strictEqual((await get('mcp')).status, 405);
    // Over the daily budget: no new chat with a message, no compare, and the chip knows.
    spend.record({ session: null, usd: 5 });
    config.update({ dailyBudgetUsd: 1, dailyBudgetStop: true });
    try {
      const t = await get('spend/today');
      assert.ok(t.body.over && t.body.stop);
      const before = store.sessions().length;
      assert.strictEqual((await post('sessions', { cwd: dir, text: 'plain hi' })).status, 409);
      assert.strictEqual((await post('compare', { cwd: dir, text: 'x', models: ['a', 'b'] })).status, 409);
      assert.strictEqual(store.sessions().length, before, 'nothing was created');
    } finally {
      config.update({ dailyBudgetUsd: 0, dailyBudgetStop: false });
    }

    // Compare: one chat per model, each in its own worktree with its model, and per-chat stats.
    const cmp = await post('compare', { cwd: dir, text: 'edit:c.txt=C', models: ['m-one', 'm-two'] });
    assert.strictEqual(cmp.status, 201);
    const chats = cmp.body.ids.map((id) => store.get(id));
    for (const c of chats) await done(c);
    assert.deepStrictEqual(chats.map((c) => c.prefs.model), ['m-one', 'm-two']);
    assert.notStrictEqual(chats[0].worktree.path, chats[1].worktree.path);
    for (const c of chats) assert.ok(fs.existsSync(path.join(c.cwd, 'c.txt')), 'each edited its own worktree');
    assert.ok(!fs.existsSync(path.join(dir, 'c.txt')), 'the main checkout is untouched');
    const st = await get(`compare/${cmp.body.group}`);
    assert.deepStrictEqual(st.body.chats.map((c) => c.stat && c.stat.files), [1, 1]);
    for (const c of chats) {
      const snaps = [c.baseSnapshot.commit];
      assert.strictEqual((await fetch(`${base}/api/sessions/${c.id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } })).status, 200);
      const refs = execFileSync('git', ['for-each-ref', 'refs/ide/snapshots'], { cwd: dir }).toString();
      assert.ok(!refs.includes(snaps[0]), 'deleting a worktree chat releases its snapshot');
    }

    const sp = await get('spend?days=7');
    assert.strictEqual(sp.status, 200);
    assert.strictEqual(sp.body.days.length, 7);
    const cc = await get('claude-config?scope=user');
    assert.strictEqual(cc.status, 200);
    assert.ok(cc.body.files.settings);
    assert.strictEqual((await post('preview', { port: 80 })).status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
