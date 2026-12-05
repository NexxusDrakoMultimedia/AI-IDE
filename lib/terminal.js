'use strict';
// A simple terminal per chat: one command at a time, run with bash in the chat's folder.
// `cd` carries over between commands; output streams to the browser. No TTY, so
// interactive programs (editors, prompts, REPLs) are not supported.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const platform = require('./platform');

const MAX_BUFFER = 200_000;
const terms = new Map(); // session id -> { cwd, buffer, child }
const listeners = new Set();
let seq = 0; // orders events against a state snapshot
const emit = (ev) => {
  ev.seq = ++seq;
  listeners.forEach((fn) => fn(ev));
};

function get(s) {
  let t = terms.get(s.id);
  if (!t) terms.set(s.id, (t = { cwd: s.cwd, buffer: '', child: null }));
  if (!fs.existsSync(t.cwd)) t.cwd = fs.existsSync(s.cwd) ? s.cwd : os.homedir();
  return t;
}
function state(s) {
  const t = get(s);
  return { cwd: t.cwd, buffer: t.buffer, running: !!t.child, seq };
}
function append(id, t, chunk) {
  t.buffer = (t.buffer + chunk).slice(-MAX_BUFFER);
  emit({ id, chunk });
}

function run(s, command) {
  const t = get(s);
  if (t.child) throw Object.assign(new Error('A command is still running. Stop it with Ctrl+C first.'), { code: 'BUSY' });
  command = String(command || '');
  if (!command.trim()) throw new Error('Type a command');
  if (command.length > 20_000) throw new Error('That command is too long');
  const sh = platform.bash();
  if (!sh) throw new Error('The terminal needs Git for Windows (it runs commands with Git Bash, as Claude Code does). Install it from git-scm.com, or set CLAUDE_CODE_GIT_BASH_PATH to bash.exe.');
  const cwdFile = path.join(os.tmpdir(), `ide-term-${crypto.randomUUID()}`);
  // The EXIT trap records the folder the command ended in, even when it calls `exit`.
  // Git Bash's `pwd -W` gives C:/... instead of /c/..., which Node can use.
  const script = `trap 'pwd${sh.windowsPaths ? ' -W' : ''} > "$__IDE_CWD_FILE"' EXIT\n${command}`;
  append(s.id, t, `${t.buffer && !t.buffer.endsWith('\n') ? '\n' : ''}$ ${command}\n`);
  const child = spawn(sh.bin, ['-lc', script], {
    cwd: t.cwd,
    detached: !platform.WIN, // its own process group, so Ctrl+C reaches everything it started
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: platform.childEnv({ __IDE_CWD_FILE: cwdFile, TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' }),
  });
  t.child = child;
  t.stopSignal = null;
  emit({ id: s.id, running: true });
  // Decode per stream so a character split across chunks stays whole, and hold back an
  // escape sequence cut off at the end of a chunk until the rest arrives.
  const reader = (stream) => {
    const dec = new StringDecoder('utf8');
    let held = '';
    const flush = (text) => {
      text = held + text;
      const cut = text.match(/\x1b(\[[0-9;?]*)?$/);
      held = cut ? cut[0] : '';
      if (cut) text = text.slice(0, -held.length);
      text = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
      if (text) append(s.id, t, text);
    };
    stream.on('data', (b) => flush(dec.write(b)));
    stream.on('end', () => flush(dec.end()));
  };
  reader(child.stdout);
  reader(child.stderr);
  const done = (code, signal) => {
    if (t.child !== child) return;
    t.child = null;
    clearTimeout(t.killTimer);
    t.killTimer = null;
    try {
      const cwd = fs.readFileSync(cwdFile, 'utf8').trim();
      if (cwd && fs.existsSync(cwd)) t.cwd = path.resolve(cwd);
    } catch {}
    fs.rm(cwdFile, { force: true }, () => {});
    // Windows ends processes without signals; report the stop that was asked for.
    if (!signal && platform.WIN && t.stopSignal) signal = t.stopSignal;
    const tail = signal ? `[stopped: ${signal}]\n` : code ? `[exit ${code}]\n` : '';
    if (tail) append(s.id, t, `${t.buffer.endsWith('\n') ? '' : '\n'}${tail}`);
    emit({ id: s.id, running: false, cwd: t.cwd });
  };
  child.on('close', done);
  // A background process that keeps the output pipe open would delay 'close' forever:
  // finish on exit, giving late output a moment, then let go of the pipes.
  child.on('exit', (code, sig) =>
    setTimeout(() => {
      if (t.child !== child) return;
      child.stdout.destroy();
      child.stderr.destroy();
      done(code, sig);
    }, 500).unref()
  );
  child.on('error', (e) => {
    append(s.id, t, `${e.message}\n`);
    done(1, null);
  });
}

function signal(s, sig = 'SIGINT') {
  const t = terms.get(s.id);
  if (!t || !t.child) return false;
  if (!t.stopSignal) t.stopSignal = sig;
  platform.killTree(t.child, sig, { group: true });
  // Escalate once if it ignores Ctrl+C.
  const child = t.child;
  if (sig !== 'SIGKILL' && !t.killTimer)
    t.killTimer = setTimeout(() => {
      t.killTimer = null;
      if (t.child === child) signal(s, 'SIGKILL');
    }, 3000).unref();
  return true;
}

function clear(s) {
  const t = get(s);
  t.buffer = '';
  emit({ id: s.id, reset: true });
}

function close(id, { sync = false } = {}) {
  const t = terms.get(id);
  if (t && t.child && sync) platform.killTree(t.child, 'SIGKILL', { group: true, sync: true });
  else if (t && t.child) signal({ id }, 'SIGKILL');
  if (t) clearTimeout(t.killTimer);
  terms.delete(id);
}
function closeAll() {
  for (const id of [...terms.keys()]) close(id, { sync: true }); // at shutdown: wait for taskkill
}

const onEvent = (fn) => listeners.add(fn);
module.exports = { state, run, signal, clear, close, closeAll, onEvent };
