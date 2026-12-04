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
// application data folder, since the executable may sit somewhere read-only.
function dataDir(env = process.env, platform = process.platform, isPackaged = packaged()) {
  if (env.IDE_DATA_DIR) return path.resolve(env.IDE_DATA_DIR);
  if (!isPackaged) return path.join(ROOT, 'data');
  const home = os.homedir();
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || env.APPDATA || path.join(home, 'AppData', 'Local'), 'ClaudeCodeIDE');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude Code IDE');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'claude-code-ide');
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

/* ---------- starting commands ---------- */

// The Node to run .js files with: this one when running from source, else `node` on PATH
// (a packaged executable is not a general Node).
function nodeBin() {
  return packaged() ? (WIN ? findOnPath('node') || 'node' : 'node') : process.execPath;
}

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
  bin = String(bin);
  if (/\.(c|m)?js$/i.test(bin)) return { command: nodeBin(), args: [bin, ...args], options: { windowsHide: true } };
  if (platform !== 'win32') return { command: bin, args, options: {} };
  const found = findOnPath(bin, env, platform);
  if (found && /\.(cmd|bat)$/i.test(found)) {
    const shim = shimTarget(found);
    if (shim) return { command: shim.node || nodeBin(), args: [shim.script, ...args], options: { windowsHide: true } };
    const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(found);
    const line = [quoteCmdArg(found, doubleEscape), ...args.map((a) => quoteCmdArg(a, doubleEscape))].join(' ');
    return { command: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsHide: true, windowsVerbatimArguments: true } };
  }
  return { command: found || bin, args, options: { windowsHide: true } };
}
function spawnBin(bin, args, options = {}) {
  const c = command(bin, args);
  return spawn(c.command, c.args, { ...options, ...c.options });
}
function execFileBin(bin, args, options, cb) {
  const c = command(bin, args);
  return require('child_process').execFile(c.command, c.args, { ...options, ...c.options }, cb);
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
  const hit = tries.find((f) => f && !/\\system32\\/i.test(f) && fs.existsSync(f));
  const r = hit ? { bin: hit, windowsPaths: true } : null;
  if (env === process.env) bashCache = r;
  return r;
}

/* ---------- stopping ---------- */

// Stop a process and what it started. Unix: the process group (when it was spawned
// detached) or the process. Windows: taskkill /T, since there are no signals or groups.
function killTree(child, sig = 'SIGTERM', { group = false } = {}) {
  if (!child || !child.pid) return;
  if (WIN) {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } catch {
      try {
        child.kill();
      } catch {}
    }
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
  const [cmd, args] = WIN ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {});
    c.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = { WIN, ROOT, packaged, dataDir, readPublic, findOnPath, shimTarget, quoteCmdArg, command, spawnBin, execFileBin, bash, killTree, openUrl, nodeBin };
