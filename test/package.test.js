'use strict';
// Runs the packaged app end to end: the built executable when IDE_EXE points at it (CI's build
// job), otherwise the bundle (dist/bundle.js, built here) under this Node. Either way the code
// under test is the single bundled file, started as a separate process.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const EXE = process.env.IDE_EXE ? path.resolve(process.env.IDE_EXE) : null;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-pkg-'));
const pkg = require('../package.json');

let launcher;
test.before(() => {
  if (EXE) {
    assert.ok(fs.existsSync(EXE), `IDE_EXE does not exist: ${EXE}`);
    launcher = { cmd: EXE, pre: [] };
  } else {
    const out = path.join(tmp, 'dist', 'bundle.js');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, require('../scripts/bundle').bundle());
    // The unpackaged bundle looks for public/ one folder up from itself.
    fs.cpSync(path.join(ROOT, 'public'), path.join(tmp, 'public'), { recursive: true });
    launcher = { cmd: process.execPath, pre: [out] };
  }
});

const baseEnv = (extra = {}) => {
  const env = { ...process.env, NO_SEED: '1', INSIGHTS: 'off', SUGGEST_TOPIC: 'off', IDE_NO_OPEN: '1', CLAUDE_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-claude.js'), ...extra };
  for (const k of ['PORT', 'HOST', 'IDE_PASSWORD', 'DEMO']) if (!(k in extra)) delete env[k];
  return env;
};
const run = (args, extra) => spawnSync(launcher.cmd, [...launcher.pre, ...args], { encoding: 'utf8', timeout: 60000, env: baseEnv(extra) });
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const until = async (fn, ms = 20000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out${last ? `: ${last.message}` : ''}`);
};
function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise((r) => child.once('exit', r));
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
  return exited;
}
function gitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  for (const a of [['init', '-q'], ['config', 'core.autocrlf', 'false']]) execFileSync('git', a, { cwd: dir, env });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  execFileSync('git', ['add', '.'], { cwd: dir, env });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir, env });
}

test('--version, --help and a bad option', () => {
  const v = run(['--version']);
  assert.strictEqual(v.status, 0, v.stderr);
  assert.strictEqual(v.stdout.trim(), pkg.version);
  const h = run(['--help']);
  assert.strictEqual(h.status, 0);
  assert.match(h.stdout, /--data-dir/);
  const bad = run(['--nope']);
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, /Unknown option --nope/);
  assert.strictEqual(run(['--port', 'abc']).status, 2);
});

test('serves the page from the package, runs a chat turn and the terminal, keeps data in --data-dir', async () => {
  const port = await freePort();
  const data = path.join(tmp, 'data');
  const repo = path.join(tmp, 'repo with space');
  gitRepo(repo);
  const child = spawn(launcher.cmd, [...launcher.pre, '--port', String(port), '--data-dir', data, '--no-open'], { env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  const base = `http://127.0.0.1:${port}`;
  try {
    await until(() => /Data: .*\r?\n/.test(log)); // the whole line, not part of it
    assert.match(log, new RegExp(`Data: ${data.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\r?\n`));

    const index = await fetch(base + '/');
    assert.strictEqual(index.status, 200);
    assert.match(index.headers.get('content-type'), /text\/html/);
    assert.match(await index.text(), /<title>Claude Code IDE<\/title>/);
    for (const f of ['app.js', 'features.js', 'features2.js', 'settings.js', 'styles.css', 'login.html', 'icon.svg', 'manifest.webmanifest']) {
      const r = await fetch(`${base}/${f}`);
      assert.strictEqual(r.status, 200, f);
      assert.strictEqual(Buffer.from(await r.arrayBuffer()).toString('utf8'), fs.readFileSync(path.join(ROOT, 'public', f), 'utf8'), `${f} matches the source`);
    }
    assert.match((await fetch(`${base}/app.js`)).headers.get('content-type'), /javascript/);
    assert.strictEqual((await fetch(`${base}/nope.js`)).status, 404);
    // A file one folder above the page's files: never served, whatever the spelling.
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SENTINEL-not-for-the-web');
    for (const bad of ['/..%2fsecret.txt', '/..%5csecret.txt', '/C:%5cWindows%5cwin.ini', '/sub//x.js']) {
      const r = await fetch(base + bad);
      assert.strictEqual(r.status, 403, bad);
      assert.doesNotMatch(await r.text(), /SENTINEL/, bad);
    }
    // %2e%2e is normalised away by URL parsing, leaving a file that is not in public/.
    const dots = await fetch(base + '/%2e%2e/secret.txt');
    assert.strictEqual(dots.status, 404);
    assert.doesNotMatch(await dots.text(), /SENTINEL/);

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.strictEqual(state.build, pkg.version);

    const post = (p, body) => fetch(`${base}/api/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const created = await post('sessions', { cwd: repo, title: 'Packaged', text: 'plain hello from the package' });
    assert.strictEqual(created.status, 201);
    const sid = (await created.json()).id;
    const reply = await until(async () => {
      const s = (await (await fetch(`${base}/api/state`)).json()).sessions.find((x) => x.id === sid);
      return s && s.status !== 'working' && s.transcript.find((t) => t.kind === 'assistant');
    });
    assert.strictEqual(reply.text, 'echo: plain hello from the package');

    const term = await post(`sessions/${sid}/term`, { command: 'echo term-ok && cd .. && pwd' });
    assert.strictEqual(term.status, 200, await term.clone().text());
    const t = await until(async () => {
      const st = await (await fetch(`${base}/api/sessions/${sid}/term`)).json();
      return !st.running && st.buffer.includes('term-ok') && st;
    });
    assert.strictEqual(fs.realpathSync.native(t.cwd), fs.realpathSync.native(tmp), '`cd` carries over, as a path Node can use');
    // The chat and its reply are written to --data-dir (saves are debounced, so wait for it).
    const saved = await until(() => {
      const st = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
      const s = st.sessions.find((x) => x.id === sid);
      return s && s.transcript.some((x) => x.kind === 'assistant' && x.text === 'echo: plain hello from the package') && s;
    });
    assert.strictEqual(saved.title, 'Packaged');
  } finally {
    await stopProcess(child);
  }
});

test('--demo wins over a demo setting saved in Settings', async () => {
  const port = await freePort();
  const data = path.join(tmp, 'data-demo');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ demo: false }));
  const child = spawn(launcher.cmd, [...launcher.pre, '--port', String(port), '--data-dir', data, '--demo', '--no-open'], { env: baseEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  try {
    await until(() => /Claude Code IDE on .*\r?\n/.test(log));
    assert.match(log, /\(demo mode\)/, log);
  } finally {
    await stopProcess(child);
  }
});

test('a second copy on the same port says so instead of crashing', async () => {
  const port = await freePort();
  const holder = net.createServer().listen(port, '127.0.0.1');
  await new Promise((r) => holder.once('listening', r));
  try {
    const r = run(['--port', String(port), '--data-dir', path.join(tmp, 'data2'), '--no-open']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /already in use/);
  } finally {
    holder.close();
  }
});

test('the executable keeps data in the user’s application data folder by default', { skip: !EXE && 'only for the built executable' }, async () => {
  const port = await freePort();
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { HOME: home, USERPROFILE: home, XDG_DATA_HOME: path.join(home, 'xdg'), LOCALAPPDATA: path.join(home, 'local') };
  const expected = process.platform === 'win32' ? path.join(home, 'local', 'ClaudeCodeIDE') : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude Code IDE') : path.join(home, 'xdg', 'claude-code-ide');
  const e = baseEnv(env);
  delete e.IDE_DATA_DIR;
  const child = spawn(EXE, ['--port', String(port), '--no-open'], { env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (c) => (log += c));
  child.stderr.on('data', (c) => (log += c));
  try {
    await until(() => /Data: .*\r?\n/.test(log));
    assert.ok(log.includes(`Data: ${expected}`), log);
    await fetch(`http://127.0.0.1:${port}/api/state`);
  } finally {
    await stopProcess(child);
  }
});
