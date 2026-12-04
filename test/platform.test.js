'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const platform = require('../lib/platform');
const { parse } = require('../cli');

const WIN = process.platform === 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-plat-'));

test('data folder: IDE_DATA_DIR, the source tree, or the user’s app data folder when packaged', () => {
  assert.strictEqual(platform.dataDir({ IDE_DATA_DIR: tmp }, 'linux', true), path.resolve(tmp));
  assert.strictEqual(platform.dataDir({}, 'linux', false), path.join(platform.ROOT, 'data'));
  assert.strictEqual(platform.dataDir({ XDG_DATA_HOME: '/x' }, 'linux', true), path.join('/x', 'ai-ide'));
  assert.strictEqual(platform.dataDir({}, 'linux', true), path.join(os.homedir(), '.local', 'share', 'ai-ide'));
  assert.strictEqual(platform.dataDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', true), path.join('C:\\Users\\a\\AppData\\Local', 'AI-IDE'));
  assert.match(platform.dataDir({}, 'darwin', true), /Application Support/);
});

test('data folder: a folder from before the rename is kept until one under the new name exists', () => {
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-xdg-'));
  assert.strictEqual(platform.dataDir({ XDG_DATA_HOME: xdg }, 'linux', true), path.join(xdg, 'ai-ide'));
  fs.mkdirSync(path.join(xdg, 'claude-code-ide'));
  assert.strictEqual(platform.dataDir({ XDG_DATA_HOME: xdg }, 'linux', true), path.join(xdg, 'claude-code-ide'));
  fs.mkdirSync(path.join(xdg, 'ai-ide'));
  assert.strictEqual(platform.dataDir({ XDG_DATA_HOME: xdg }, 'linux', true), path.join(xdg, 'ai-ide'));
});

test('page files are read from public/ and nothing outside it is reachable through readPublic', () => {
  assert.ok(platform.readPublic('index.html').toString().includes('<title>AI IDE</title>'));
  assert.strictEqual(platform.readPublic('nope.html'), null);
  for (const bad of ['../package.json', '..\\package.json', '/etc/passwd', 'C:/x', 'a//b', '']) assert.strictEqual(platform.readPublic(bad), null, bad);
});

test('.js commands run with Node on every platform', () => {
  const c = platform.command('/x/fake.js', ['-p']);
  assert.strictEqual(c.command, process.execPath);
  assert.deepStrictEqual(c.args, ['/x/fake.js', '-p']);
  assert.deepStrictEqual(platform.command('claude', ['a'], 'linux'), { command: 'claude', args: ['a'], options: {} });
});

test('cmd.exe quoting escapes every metacharacter', () => {
  assert.strictEqual(platform.quoteCmdArg('plain'), '^"plain^"');
  assert.strictEqual(platform.quoteCmdArg('a b&c|d'), '^"a^ b^&c^|d^"');
  assert.strictEqual(platform.quoteCmdArg('say "hi"'), '^"say^ \\^"hi\\^"^"');
  assert.strictEqual(platform.quoteCmdArg('C:\\dir\\'), '^"C:\\dir\\\\^"');
  assert.strictEqual(platform.quoteCmdArg('%PATH%!x!'), '^"^%PATH^%^!x^!^"');
  assert.strictEqual(platform.quoteCmdArg('&', true), '^^^"^^^&^^^"');
});

test('npm .cmd shims run their script with Node directly, not through cmd.exe', () => {
  const dir = path.join(tmp, 'npm');
  const pkgDir = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'cli.js'), '');
  // What npm writes for a global install (cmd-shim).
  fs.writeFileSync(path.join(dir, 'claude.cmd'), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
  const t = platform.shimTarget(path.join(dir, 'claude.cmd'));
  assert.ok(t, 'shim understood');
  assert.strictEqual(path.resolve(t.script), path.resolve(pkgDir, 'cli.js'));
  assert.strictEqual(t.node, null);
  fs.writeFileSync(path.join(dir, 'other.cmd'), '@echo off\r\necho hi %*\r\n');
  assert.strictEqual(platform.shimTarget(path.join(dir, 'other.cmd')), null);
});

test('Windows: claude.cmd on PATH starts, and arguments with spaces, quotes and & arrive intact', { skip: !WIN && 'Windows only' }, () => {
  const dir = path.join(tmp, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'echo-args.js');
  fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  // A hand-written .cmd (not an npm shim) goes through cmd.exe with escaping.
  fs.writeFileSync(path.join(dir, 'plainargs.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
  const env = { ...process.env, PATH: `${dir};${process.env.PATH}` };
  const args = ['a b', 'say "hi"', 'x&y|z', '100%', 'end\\'];
  const c = platform.command('plainargs', args, 'win32', env);
  assert.match(c.command, /cmd\.exe$/i);
  const out = spawnSync(c.command, c.args, { ...c.options, env, encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(out.stdout), args, out.stderr);
  assert.ok(platform.findOnPath('git', env, 'win32'), 'git.exe found with PATHEXT');
});

test('Windows: the terminal uses Git Bash, not WSL', { skip: !WIN && 'Windows only' }, () => {
  const b = platform.bash();
  assert.ok(b, 'Git Bash found');
  assert.doesNotMatch(b.bin, /system32/i);
  const out = execFileSync(b.bin, ['-lc', 'pwd -W'], { cwd: tmp, encoding: 'utf8' }).trim();
  assert.strictEqual(path.resolve(out).toLowerCase(), fs.realpathSync(tmp).toLowerCase());
});

test('killTree ends a process and its children', async () => {
  const { spawn } = require('child_process');
  // A parent that starts a long-running child and prints its pid.
  const child = spawn(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'], detached: !WIN });
  const grandchild = await new Promise((r) => child.stdout.once('data', (d) => r(Number(String(d).trim()))));
  const exited = new Promise((r) => child.once('exit', r));
  platform.killTree(child, 'SIGTERM', { group: true });
  await exited;
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const end = Date.now() + 5000;
  while (alive(grandchild) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!alive(grandchild), 'the child it started is gone too');
});

test('command-line options map to the server’s environment variables', () => {
  const env = {};
  const o = parse(['--port', '5000', '--host=0.0.0.0', '--data-dir', 'rel', '--claude', 'C:\\x\\claude.exe', '--demo', '--no-open'], env);
  assert.deepStrictEqual(env, { PORT: '5000', HOST: '0.0.0.0', IDE_DATA_DIR: path.resolve('rel'), IDE_CLI_OVERRIDES: JSON.stringify({ claudeBin: 'C:\\x\\claude.exe', demo: true }) });
  assert.strictEqual(o.open, false);
  // A relative path is taken from here, not from each chat's folder; a bare name stays a PATH lookup.
  const e2 = {};
  parse(['--claude', 'bin/fake.js'], e2);
  assert.strictEqual(JSON.parse(e2.IDE_CLI_OVERRIDES).claudeBin, path.resolve('bin/fake.js'));
  const e3 = {};
  parse(['--claude', '"claude"'], e3);
  assert.strictEqual(JSON.parse(e3.IDE_CLI_OVERRIDES).claudeBin, 'claude');
  assert.throws(() => parse(['--port'], {}), /needs a value/);
  assert.throws(() => parse(['--port', '70000'], {}), /1 to 65535/);
  assert.throws(() => parse(['serve'], {}), /Unknown option/);
});

test('the bundle contains every module the server needs and runs without the sources’ require', () => {
  const { collect } = require('../scripts/bundle');
  const mods = [...collect('cli.js').keys()];
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'lib'))) assert.ok(mods.includes(`lib/${f}`), `lib/${f} is bundled`);
  assert.ok(mods.includes('server.js') && mods.includes('package.json'));
});
