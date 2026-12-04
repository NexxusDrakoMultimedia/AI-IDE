'use strict';
// A simple terminal per chat: one command at a time, run with bash in the chat's folder.
// `cd` carries over between commands; output streams to the browser. No TTY, so
// interactive programs (editors, prompts, REPLs) are not supported.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BUFFER = 200_000;
const terms = new Map(); // session id -> { cwd, buffer, child }
const listeners = new Set();
const emit = (ev) => listeners.forEach((fn) => fn(ev));

function get(s) {
  let t = terms.get(s.id);
  if (!t) terms.set(s.id, (t = { cwd: s.cwd, buffer: '', child: null }));
  if (!fs.existsSync(t.cwd)) t.cwd = fs.existsSync(s.cwd) ? s.cwd : os.homedir();
  return t;
}
function state(s) {
  const t = get(s);
  return { cwd: t.cwd, buffer: t.buffer, running: !!t.child };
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
  const cwdFile = path.join(os.tmpdir(), `ide-term-${crypto.randomUUID()}`);
  // The EXIT trap records the folder the command ended in, even when it calls `exit`.
  const script = `trap 'pwd > "$__IDE_CWD_FILE"' EXIT\n${command}`;
  append(s.id, t, `${t.buffer && !t.buffer.endsWith('\n') ? '\n' : ''}$ ${command}\n`);
  const child = spawn('bash', ['-lc', script], {
    cwd: t.cwd,
    detached: true, // its own process group, so Ctrl+C reaches everything it started
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, __IDE_CWD_FILE: cwdFile, TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  t.child = child;
  emit({ id: s.id, running: true });
  const strip = (b) => b.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  child.stdout.on('data', (b) => append(s.id, t, strip(b)));
  child.stderr.on('data', (b) => append(s.id, t, strip(b)));
  const done = (code, signal) => {
    if (t.child !== child) return;
    t.child = null;
    try {
      const cwd = fs.readFileSync(cwdFile, 'utf8').trim();
      if (cwd && fs.existsSync(cwd)) t.cwd = cwd;
    } catch {}
    fs.rm(cwdFile, { force: true }, () => {});
    const tail = signal ? `[stopped: ${signal}]\n` : code ? `[exit ${code}]\n` : '';
    if (tail) append(s.id, t, `${t.buffer.endsWith('\n') ? '' : '\n'}${tail}`);
    emit({ id: s.id, running: false, cwd: t.cwd });
  };
  child.on('close', done);
  child.on('error', (e) => {
    append(s.id, t, `${e.message}\n`);
    done(1, null);
  });
}

function signal(s, sig = 'SIGINT') {
  const t = terms.get(s.id);
  if (!t || !t.child) return false;
  try {
    process.kill(-t.child.pid, sig);
  } catch {
    try {
      t.child.kill(sig);
    } catch {}
  }
  // Escalate if it ignores Ctrl+C.
  const child = t.child;
  setTimeout(() => t.child === child && signal(s, 'SIGKILL'), sig === 'SIGKILL' ? 0 : 3000).unref();
  return true;
}

function clear(s) {
  const t = get(s);
  t.buffer = '';
  emit({ id: s.id, reset: true });
}

function close(id) {
  const t = terms.get(id);
  if (t && t.child) signal({ id }, 'SIGKILL');
  terms.delete(id);
}
function closeAll() {
  for (const id of [...terms.keys()]) close(id);
}

const onEvent = (fn) => listeners.add(fn);
module.exports = { state, run, signal, clear, close, closeAll, onEvent };
