'use strict';
// Run one shell command line in a folder, the way the terminal does (bash; Git Bash on
// Windows), with a time limit, and keep the end of its output. Used for worktree setup and
// for checks. The whole process tree is stopped on timeout or cancel.

const { spawn } = require('child_process');
const platform = require('./platform');

const KEEP = 200_000; // characters of output kept (the end, where failures are)

// Returns { promise, cancel }. The promise resolves { code, signal, out, ms, timedOut, cancelled, error }.
function run(command, cwd, { timeoutMs = 600_000, onData, env } = {}) {
  const sh = platform.bash();
  const started = Date.now();
  let out = '';
  let child;
  let timedOut = false;
  let cancelled = false;
  const append = (c) => {
    const text = String(c);
    out = (out + text).slice(-KEEP);
    if (onData) onData(text);
  };
  const promise = new Promise((resolve) => {
    if (!sh) return resolve({ code: null, out: '', ms: 0, error: 'Git Bash was not found. Install Git for Windows, or set CLAUDE_CODE_GIT_BASH_PATH.' });
    try {
      child = spawn(sh.bin, ['-lc', command], { cwd, env: { ...process.env, CI: '1', FORCE_COLOR: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: !platform.WIN, windowsHide: true });
    } catch (e) {
      return resolve({ code: null, out: '', ms: 0, error: e.message });
    }
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      timedOut = true;
      platform.killTree(child, 'SIGKILL', { group: true });
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, out, ms: Date.now() - started, error: e.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, ms: Date.now() - started, timedOut, cancelled });
    });
  });
  return {
    promise,
    cancel() {
      cancelled = true;
      if (child) platform.killTree(child, 'SIGKILL', { group: true });
    },
  };
}

// The last lines of a log, for a message to Claude or a card.
function tail(text, lines = 120, chars = 12_000) {
  const t = String(text || '').split('\n').slice(-lines).join('\n');
  return t.length > chars ? t.slice(-chars) : t;
}

module.exports = { run, tail };
