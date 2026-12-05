'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-feat-'));
process.env.IDE_DATA_DIR = path.join(tmp, 'data');
process.env.NO_SEED = '1';
process.env.CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.js');
process.env.INSIGHTS = 'off';
process.env.SUGGEST_TOPIC = 'off';
process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude-home');

const P = require('../lib/parse');
const uploads = require('../lib/uploads');
const store = require('../lib/store');
const runner = require('../lib/runner');
const worktree = require('../lib/worktree');
const gitlib = require('../lib/git');
const importer = require('../lib/import');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC', 'base64');
const until = async (fn, ms = 5000) => {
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
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  return g;
}

test('approval cards phrase the request and explain "remember"', () => {
  assert.strictEqual(P.requestText('Write', { file_path: '/r/color.txt' }), 'Write color.txt');
  assert.strictEqual(P.requestText('Bash', { command: 'npm test', description: 'Run tests' }), 'Run Run tests');
  assert.match(P.suggestionText([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' }]), /^Allow Bash\(npm test:\*\) in this project/);
  assert.deepStrictEqual(P.approvalDetail('Bash', { command: 'ls' }), { kind: 'command', text: 'ls' });
  assert.strictEqual(P.approvalDetail('Edit', { file_path: '/r/a.js', old_string: 'a', new_string: 'b' }, '/r').file, 'a.js');
});

test('uploads accept real images only', () => {
  const [im] = uploads.saveAll([{ data: PNG.toString('base64') }]);
  assert.match(im.id, /\.png$/);
  assert.ok(uploads.file(im.id));
  assert.strictEqual(uploads.blocks([im])[0].source.media_type, 'image/png');
  assert.throws(() => uploads.saveAll([{ data: Buffer.from('<svg/>').toString('base64') }]), /not a PNG/);
  assert.throws(() => uploads.saveAll(Array(7).fill({ data: PNG.toString('base64') })), /At most 6/);
  assert.strictEqual(uploads.file('../state.json'), null);
  uploads.removeAll([im]);
  assert.strictEqual(uploads.file(im.id), null);
});

test('a permission request waits for your answer and carries images', async () => {
  const dir = path.join(tmp, 'ap');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  const images = uploads.saveAll([{ data: PNG.toString('base64') }]);
  runner.send(s.id, 'write x', { images });
  const card = await until(() => s.transcript.find((t) => t.kind === 'approval'));
  assert.strictEqual(card.state, 'pending');
  assert.strictEqual(card.summary, 'Write x.txt');
  assert.strictEqual(s.needsApproval, 1);
  assert.ok(!s.transcript.some((t) => t.kind === 'diff'), 'diff is held until allowed');
  assert.throws(() => runner.answer(s.id, card.id, 'maybe'), /Unknown decision/);
  runner.answer(s.id, card.id, 'always');
  assert.throws(() => runner.answer(s.id, card.id, 'allow'), /already answered/);
  await until(() => s.status !== 'working');
  const reply = s.transcript.filter((t) => t.kind === 'assistant').pop().text;
  assert.strictEqual(reply, 'decision=allow images=1 remembered=1');
  assert.ok(s.transcript.some((t) => t.kind === 'diff'));
  assert.strictEqual(s.needsApproval, 0);
  assert.strictEqual(s.claudeSessionId, 'fake-session');
});

test('deny sends your reason and stop expires open requests', async () => {
  const dir = path.join(tmp, 'ap2');
  fs.mkdirSync(dir);
  const s = store.create({ cwd: dir });
  runner.send(s.id, 'write x');
  let card = await until(() => s.transcript.find((t) => t.kind === 'approval'));
  runner.answer(s.id, card.id, 'deny', 'not now');
  await until(() => s.status !== 'working');
  assert.match(s.transcript.filter((t) => t.kind === 'assistant').pop().text, /^decision=deny/);
  assert.ok(!s.transcript.some((t) => t.kind === 'diff'));

  runner.send(s.id, 'again');
  card = await until(() => s.transcript.filter((t) => t.kind === 'approval')[1]);
  runner.stop(s.id);
  await until(() => s.status !== 'working');
  assert.strictEqual(card.state, 'expired');
  assert.strictEqual(s.needsApproval, 0);
});

test('worktrees: create, refuse dirty merge, merge, report conflicts, remove', async () => {
  const dir = path.join(tmp, 'wt-repo');
  const g = repo(dir);
  const wt = await worktree.create(dir, 12, 'Fix the Login!');
  assert.strictEqual(wt.branch, 'ide/0012-fix-the-login');
  assert.strictEqual(wt.baseBranch, 'main');
  assert.ok(fs.existsSync(path.join(wt.path, 'a.txt')));
  await assert.rejects(worktree.merge(wt), /nothing to merge/);
  fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
  await assert.rejects(worktree.merge(wt), /uncommitted/);
  await gitlib.commit(wt.path, 'Add b');
  const r = await worktree.merge(wt, 'Merge chat 12');
  assert.strictEqual(r.merged, 1);
  assert.strictEqual(r.into, 'main');
  assert.ok(r.undo && r.undo.mergeCommit && r.undo.preHead);
  assert.ok(fs.existsSync(path.join(dir, 'b.txt')));

  // A conflicting change on both sides is aborted, leaving main untouched.
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'theirs\n');
  await gitlib.commit(wt.path, 'Change a there');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'ours\n');
  g('commit', '-qam', 'Change a here');
  await assert.rejects(worktree.merge(wt), /conflict in a\.txt/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'ours\n');
  assert.strictEqual(g('status', '--porcelain'), '');

  fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'x');
  await assert.rejects(worktree.remove(wt), /uncommitted/);
  const rm = await worktree.remove(wt, { force: true });
  assert.strictEqual(rm.removed, true);
  assert.strictEqual(rm.branchDeleted, false, 'unmerged branch is kept');
  assert.ok(!fs.existsSync(wt.path));
  await assert.rejects(worktree.create(tmp, 1, 'x'), /not in a git repository/);
});

test('git actions: diff, commit and PR links', async () => {
  const dir = path.join(tmp, 'git-repo');
  repo(dir);
  fs.appendFileSync(path.join(dir, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'n');
  const d = await gitlib.diff(dir);
  assert.match(d.diff, /\+two/);
  assert.deepStrictEqual(d.untracked, ['new.txt']);
  const info = await gitlib.repoInfo(dir);
  assert.deepStrictEqual(info.uncommitted.sort(), ['a.txt', 'new.txt']);
  await assert.rejects(gitlib.commit(dir, '  '), /Write a commit message/);
  const c = await gitlib.commit(dir, 'Add two');
  assert.match(c.commit, /Add two$/);
  await assert.rejects(gitlib.commit(dir, 'again'), /Nothing to commit/);
  assert.strictEqual(gitlib.webBase('git@github.com:acme/widget.git'), 'https://github.com/acme/widget');
  assert.strictEqual(gitlib.webBase('https://token@github.com/acme/widget'), 'https://github.com/acme/widget');
  assert.strictEqual(gitlib.webBase('/local/path'), null);
});

test('import reads Claude Code history and skips plumbing', () => {
  const proj = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-r');
  fs.mkdirSync(proj, { recursive: true });
  const id = '11111111-2222-3333-4444-555555555555';
  const lines = [
    { type: 'user', isMeta: true, message: { role: 'user', content: '<command-name>/clear</command-name>' }, cwd: tmp, timestamp: '2026-12-01T10:00:00Z' },
    { type: 'user', message: { role: 'user', content: 'Fix the flaky test' }, cwd: tmp, gitBranch: 'main', timestamp: '2026-12-01T10:00:01Z' },
    { type: 'assistant', message: { model: 'm1', content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/r/x.test.js' } }], usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } }, timestamp: '2026-12-01T10:00:02Z' },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'file' }] }, timestamp: '2026-12-01T10:00:03Z' },
    { type: 'assistant', message: { model: 'm1', content: [{ type: 'text', text: 'Fixed it.' }] }, timestamp: '2026-12-01T10:00:04Z' },
    { type: 'user', isSidechain: true, message: { role: 'user', content: 'agent prompt' }, timestamp: '2026-12-01T10:00:05Z' },
  ];
  fs.writeFileSync(path.join(proj, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.writeFileSync(path.join(proj, 'not-a-session.jsonl'), '{}');
  const list = importer.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].title, 'Fix the flaky test');
  assert.strictEqual(list[0].branch, 'main');
  const { session } = importer.importOne(id);
  assert.strictEqual(session.claudeSessionId, id);
  assert.strictEqual(session.cwd, tmp);
  assert.deepStrictEqual(session.transcript.filter((t) => t.kind !== 'note').map((t) => t.kind), ['user', 'steps', 'assistant']);
  assert.strictEqual(session.model, 'm1');
  assert.strictEqual(session.context.used, 100);
  assert.strictEqual(importer.importOne(id).existed, true);
  assert.strictEqual(importer.list()[0].imported, true);
  assert.throws(() => importer.importOne('../../etc/passwd'), /Not a Claude Code session id/);
});
