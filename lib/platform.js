'use strict';
// Everything that differs between running from source and running as a single executable,
// or between Linux, macOS and Windows: where data lives, where the page's files come from,
// how to start a command (npm's .cmd shims, .js scripts), the terminal's shell, stopping a
// process and everything it started, and opening the browser.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const WIN = process.platform === 'win32';

let sea = null;
try {
  sea = require('node:sea');
} catch {}
const packaged = () => !!(sea && sea.isSea && sea.isSea());

// The source tree (this file is lib/platform.js). The bundler sets __dirname the same way.
const ROOT = path.resolve(__dirname, '..');

// Data folder: IDE_DATA_DIR, else ./data next to the source, else (packaged) the user's
// application data folder, since the executable may sit somewhere read-only. The project was
// called Claude Code IDE up to 0.1.0: a folder under that name is still used while no folder
// under the new name exists, so upgrading keeps your chats without moving anything.
const DATA_NAMES = { win32: ['AI-IDE', 'ClaudeCodeIDE'], darwin: ['AI IDE', 'Claude Code IDE'], other: ['ai-ide', 'claude-code-ide'] };
function dataDir(env = process.env, platform = process.platform, isPackaged = packaged(), exists = fs.existsSync) {
  if (env.IDE_DATA_DIR) return path.resolve(env.IDE_DATA_DIR);
  if (!isPackaged) return path.join(ROOT, 'data');
  const home = os.homedir();
  const base = platform === 'win32' ? env.LOCALAPPDATA || env.APPDATA || path.join(home, 'AppData', 'Local')
    : platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const [name, old] = (DATA_NAMES[platform] || DATA_NAMES.other).map((n) => path.join(base, n));
  return !exists(name) && exists(old) ? old : name;
}

// A file of the page (public/...). Packaged, it is an asset inside the executable.
function readPublic(rel) {
  rel = String(rel).split(/[\\/]/).join('/');
  if (!rel || rel.split('/').some((p) => p === '..' || p === '') || /^[a-zA-Z]:/.test(rel) || rel.includes('\0')) return null;
  if (packaged()) {
    try {
      return Buffer.from(sea.getAsset(`public/${rel}`));
    } catch {
      return null;
    }
  }
  try {
    return fs.readFileSync(path.join(ROOT, 'public', rel));
  } catch {
    return null;
  }
}

/* ---------- the environment children get ---------- */

// The IDE's own secrets: the one list of environment variables that must never reach a child
// process (Claude Code, a chat's shell or terminal, git, gh, a preview). Anything else named
// IDE_ and ending in one of the secret words below is covered too, so a future setting such as
// IDE_SHARE_SECRET is scrubbed without anyone remembering to add it here. Tools' own
// credentials (GH_TOKEN, ANTHROPIC_API_KEY, SSH_AUTH_SOCK, HOME, PATH...) are not the IDE's
// and pass through.
const IDE_SECRET_ENV = ['IDE_PASSWORD', 'IDE_PASSWORD_HASH', 'IDE_AUTH_TOKEN', 'IDE_SHARE_SECRET', 'IDE_ACTION_SECRET', 'IDE_APPROVAL_SECRET', 'IDE_VAPID_PRIVATE_KEY', 'IDE_VAPID_PUBLIC_KEY', 'IDE_PUSH_KEY', 'IDE_CLI_OVERRIDES'];
const IDE_SECRET_PATTERN = /^IDE_.*(PASSWORD|SECRET|TOKEN|KEY|HASH|VAPID)/;
const isIdeSecret = (name) => {
  const n = String(name).toUpperCase(); // Windows environment names are case-insensitive
  return IDE_SECRET_ENV.includes(n) || IDE_SECRET_PATTERN.test(n);
};

// process.env (or `base`) without the IDE's secrets, plus `extra`. Use it for every child.
function childEnv(extra = {}, base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base)) if (!isIdeSecret(k)) out[k] = v;
  return Object.assign(out, extra);
}

/* ---------- starting commands ---------- */

// The Node to run .js files with: this one when running from source, else `node` on PATH
// (a packaged executable is not a general Node).
function nodeBin() {
  return packaged() ? resolveBin('node') : process.execPath;
}

// Windows looks for a bare command name in the current folder before PATH, so `git` run in a
// chat's folder could start a git.exe that the folder contains. Resolve names on PATH first;
// a name that is not on PATH becomes a path that does not exist, so starting it fails cleanly.
const resolved = new Map();
function resolveBin(name, env = process.env, platform = process.platform) {
  if (platform !== 'win32' || /[\\/]/.test(name)) return name;
  if (env === process.env && resolved.has(name)) return resolved.get(name);
  const found = findOnPath(name, env, platform);
  const r = found || path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', `${name}-not-on-PATH.exe`);
  if (env === process.env && found) resolved.set(name, r);
  return r;
}
const gitBin = () => resolveBin('git');
const system32 = (exe) => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', exe);

// PATH lookup with Windows' extensions. Returns the full path or null.
function findOnPath(name, env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const P = platform === process.platform ? path : win ? path.win32 : path.posix;
  const exts = win ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const hasExt = win && /\.[^\\/.]+$/.test(name);
  const isFile = (f) => {
    try {
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  };
  const candidates = (base) => (hasExt || !win ? [base] : exts.map((e) => base + e.toLowerCase()).concat(exts.map((e) => base + e)));
  if (/[\\/]/.test(name)) {
    for (const c of candidates(name)) if (isFile(c)) return c;
    return null;
  }
  const dirs = String(env.PATH || env.Path || '').split(win ? ';' : ':').filter(Boolean);
  for (const d of dirs) for (const c of candidates(P.join(d.replace(/^"(.*)"$/, '$1'), name))) if (isFile(c)) return c;
  return null;
}

// npm's .cmd shim runs `node <package>/cli.js %*`. Run that script directly instead of
// going through cmd.exe, which re-parses (and can misread) every argument.
function shimTarget(cmdFile) {
  let text;
  try {
    text = fs.readFileSync(cmdFile, 'utf8');
  } catch {
    return null;
  }
  const m = /"%(?:~dp0|dp0)%?\\?([^"%]+?\.(?:js|cjs|mjs))"/i.exec(text);
  if (!m) return null;
  const script = path.join(path.dirname(cmdFile), ...m[1].split(/[\\/]/));
  if (!fs.existsSync(script)) return null;
  const localNode = path.join(path.dirname(cmdFile), 'node.exe');
  return { script, node: fs.existsSync(localNode) ? localNode : null };
}

// Quoting for cmd.exe /s /c "...", as cross-spawn does: CommandLineToArgvW quoting, then
// cmd's metacharacters escaped with ^ (twice for node_modules/.bin shims, which cmd parses twice).
function quoteCmdArg(arg, doubleEscape = false) {
  let a = String(arg);
  a = a.replace(/(\\*)"/g, '$1$1\\"');
  a = a.replace(/(\\*)$/, '$1$1');
  a = `"${a}"`;
  const meta = /([()\][%!^"`<>&|;, *?])/g;
  a = a.replace(meta, '^$1');
  if (doubleEscape) a = a.replace(meta, '^$1');
  return a;
}

// How to start `bin args`: { command, args, options } for spawn or execFile.
function command(bin, args = [], platform = process.platform, env = process.env) {
  bin = String(bin).trim().replace(/^"(.*)"$/, '$1'); // Explorer's "Copy as path" adds quotes
  if (/\.(c|m)?js$/i.test(bin)) return { command: nodeBin(), args: [bin, ...args], options: { windowsHide: true } };
  if (platform !== 'win32') return { command: bin, args, options: {} };
  const found = findOnPath(bin, env, platform);
  if (found && /\.(cmd|bat)$/i.test(found)) {
    const shim = shimTarget(found);
    if (shim) return { command: shim.node || nodeBin(), args: [shim.script, ...args], options: { windowsHide: true } };
    // cmd.exe cannot pass these through safely.
    if (args.some((a) => /[\r\n\0]/.test(String(a)))) throw new Error(`Cannot pass a line break to ${path.basename(found)} through cmd.exe`);
    // As cross-spawn does: the command escaped once and unquoted; arguments escaped once, or
    // twice for node_modules\.bin shims, which cmd parses twice.
    const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(found);
    const cmdName = found.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');
    const line = [cmdName, ...args.map((a) => quoteCmdArg(a, doubleEscape))].join(' ');
    return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsHide: true, windowsVerbatimArguments: true } };
  }
  return { command: found || resolveBin(bin, env, platform), args, options: { windowsHide: true } };
}
function spawnBin(bin, args, options = {}) {
  const c = command(bin, args);
  return spawn(c.command, c.args, { ...options, env: options.env ? childEnv({}, options.env) : childEnv(), ...c.options });
}
function execFileBin(bin, args, options, cb) {
  const c = command(bin, args);
  return require('child_process').execFile(c.command, c.args, { ...options, env: options.env ? childEnv({}, options.env) : childEnv(), ...c.options }, cb);
}

/* ---------- the terminal's shell ---------- */

// bash on Linux and macOS. On Windows, Git for Windows' bash (as Claude Code itself uses),
// never System32\bash.exe, which is WSL and sees a different file system.
let bashCache;
function bash(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return { bin: 'bash', windowsPaths: false };
  if (bashCache !== undefined && env === process.env) return bashCache;
  const tries = [];
  if (env.CLAUDE_CODE_GIT_BASH_PATH) tries.push(env.CLAUDE_CODE_GIT_BASH_PATH);
  const git = findOnPath('git', env, platform);
  if (git) {
    // ...\Git\cmd\git.exe or ...\Git\bin\git.exe or ...\Git\mingw64\bin\git.exe
    let dir = path.win32.dirname(git);
    for (let i = 0; i < 3; i++, dir = path.win32.dirname(dir)) tries.push(path.win32.join(dir, 'bin', 'bash.exe'));
  }
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')]) if (base) tries.push(path.win32.join(base, 'Git', 'bin', 'bash.exe'));
  const scoop = env.SCOOP || (env.USERPROFILE && path.win32.join(env.USERPROFILE, 'scoop'));
  if (scoop) tries.push(path.win32.join(scoop, 'apps', 'git', 'current', 'bin', 'bash.exe'));
  const hit = tries.find((f) => f && !/\\system32\\/i.test(f) && fs.existsSync(f));
  const r = hit ? { bin: hit, windowsPaths: true } : null;
  if (env === process.env && r) bashCache = r; // not found: look again next time (Git may be installed meanwhile)
  return r;
}

/* ---------- stopping ---------- */

// Stop a process and what it started. Unix: the process group (when it was spawned
// detached) or the process. Windows: taskkill /T, since there are no signals or groups.
// On Windows it does not wait for taskkill unless sync (at shutdown), so a request never blocks.
function killTree(child, sig = 'SIGTERM', { group = false, sync = false } = {}) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null && child.exitCode !== undefined) return; // already gone: its pid may be reused
  if (child.signalCode) return;
  if (WIN) {
    const args = ['/pid', String(child.pid), '/T', '/F'];
    const fallback = () => {
      try {
        child.kill();
      } catch {}
    };
    if (sync) {
      try {
        execFileSync(system32('taskkill.exe'), args, { stdio: 'ignore', windowsHide: true, timeout: 5000, env: childEnv() });
      } catch {
        fallback();
      }
    } else require('child_process').execFile(system32('taskkill.exe'), args, { windowsHide: true, timeout: 5000, env: childEnv() }, (err) => err && fallback());
    return;
  }
  if (group) {
    try {
      return process.kill(-child.pid, sig);
    } catch {}
  }
  try {
    child.kill(sig);
  } catch {}
}

/* ---------- browser ---------- */

function openUrl(url) {
  if (!/^https?:\/\/[\w.\-[\]:]+\/?[\w\-./?=&%]*$/.test(url)) return false;
  const [cmd, args] = WIN ? [system32('rundll32.exe'), ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, env: childEnv() });
    c.on('error', () => {});
    c.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = { childEnv, isIdeSecret, IDE_SECRET_ENV, WIN, ROOT, packaged, dataDir, readPublic, findOnPath, shimTarget, quoteCmdArg, command, spawnBin, execFileBin, bash, killTree, openUrl, nodeBin, resolveBin, gitBin };
