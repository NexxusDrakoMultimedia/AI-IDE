'use strict';
// Worktree setup: when a chat gets its own worktree, copy the files git does not carry
// (.env, local config) from the main checkout and run the repository's setup command
// (npm ci, ...). Messages sent meanwhile wait and go to Claude once setup succeeds.
//
// State lives on the session as s.setup = { state, command, copied, missing, log, startedAt, ms, error }
// with state running | ok | failed | skipped, and s.setupQueue = [{ text, images }].

const fs = require('fs');
const path = require('path');
const store = require('./store');
const repoconf = require('./repoconf');
const shell = require('./shell');

const runningJobs = new Map(); // session id → { cancel }
let deps = { send: () => {}, changed: () => {} };
function init(d) {
  deps = { ...deps, ...d };
}

const needed = (recipe) => !!(recipe && (recipe.command || (recipe.copy && recipe.copy.length)));

// Copy listed files and folders from the main checkout into the worktree, never over a file
// the worktree already has. Returns { copied, missing }.
function copyFiles(fromTop, toTop, list) {
  const copied = [];
  const missing = [];
  for (const rel of list || []) {
    const clean = repoconf.safeRel(rel);
    if (!clean) continue;
    const src = path.join(fromTop, clean);
    const dst = path.join(toTop, clean);
    if (!fs.existsSync(src)) {
      missing.push(clean);
      continue;
    }
    if (fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true, errorOnExist: false, force: false });
    copied.push(clean);
  }
  return { copied, missing };
}

// Start setup for a worktree chat. Resolves when it ends (it never throws).
// The recipe is stored under the repository's main checkout; files are copied from the
// checkout the chat started in (wt.base), where your .env lives.
async function recipeOf(wt) {
  return repoconf.get((await repoconf.mainTop(wt.base)) || wt.base).setup;
}
const starts = new Map(); // session id → the latest start() call, so an older one stops
async function start(s) {
  const wt = s.worktree;
  if (!wt || wt.removed) return;
  const me = {};
  starts.set(s.id, me);
  const prev = s.setup;
  cancel(s.id);
  // Running from the first moment, so a message sent right after start() is held while the
  // recipe is looked up (that needs git).
  s.setup = { state: 'running', preparing: true, copied: [], missing: [], log: '', startedAt: Date.now() };
  let recipe;
  try {
    recipe = await recipeOf(wt);
  } catch {
    recipe = null;
  }
  if (starts.get(s.id) !== me || !store.get(s.id)) return;
  if (!needed(recipe)) {
    // Nothing (any more) to set up: let held messages go.
    if (!prev) delete s.setup;
    else s.setup = { ...prev, state: prev.state === 'ok' ? 'ok' : 'skipped', error: undefined };
    if (prev && prev.state !== 'ok' && s.status === 'waiting' && !s.needsApproval) s.status = 'ready';
    flush(s);
    store.save();
    deps.changed(s);
    return;
  }
  s.setup = { state: 'running', command: recipe.command, copied: [], missing: [], log: '', startedAt: Date.now() };
  store.save();
  deps.changed(s);
  try {
    Object.assign(s.setup, copyFiles(wt.base, wt.path, recipe.copy));
  } catch (e) {
    return finish(s, { state: 'failed', error: `Copying files failed: ${e.message}` });
  }
  if (!recipe.command) return finish(s, { state: 'ok' });
  let lastEmit = 0;
  const job = shell.run(recipe.command, wt.path, {
    timeoutMs: recipe.timeoutSec * 1000,
    onData: (text) => {
      s.setup.log = (s.setup.log + text).slice(-20_000);
      if (Date.now() - lastEmit > 500) {
        lastEmit = Date.now();
        deps.changed(s);
      }
    },
  });
  runningJobs.set(s.id, job);
  const r = await job.promise;
  if (runningJobs.get(s.id) === job) runningJobs.delete(s.id);
  if (!store.get(s.id) || r.cancelled) return; // deleted, or replaced by a retry or skip
  s.setup.log = shell.tail(r.out, 400, 20_000);
  if (r.error) return finish(s, { state: 'failed', error: r.error });
  if (r.timedOut) return finish(s, { state: 'failed', error: `Setup took longer than ${recipe.timeoutSec} seconds and was stopped` });
  if (r.code !== 0) return finish(s, { state: 'failed', error: `The setup command exited with code ${r.code}` });
  finish(s, { state: 'ok', ms: r.ms });
}

function finish(s, patch) {
  Object.assign(s.setup, patch, { ms: patch.ms || Date.now() - s.setup.startedAt });
  if (s.setup.state === 'ok' || s.setup.state === 'skipped') flush(s);
  else s.status = 'waiting';
  store.save();
  deps.changed(s);
}

// Send what was queued while setting up.
function flush(s) {
  const queue = s.setupQueue || [];
  delete s.setupQueue;
  if (!queue.length) return;
  const text = queue.map((q) => q.text).filter(Boolean).join('\n\n');
  const images = queue.flatMap((q) => q.images || []);
  // A scheduled (unattended) message keeps the unattended profile after waiting.
  const unattended = queue.some((q) => q.unattended);
  const auto = (queue.find((q) => q.auto) || {}).auto || undefined;
  try {
    deps.send(s.id, text, { images, unattended, auto });
  } catch (e) {
    s.transcript.push({ kind: 'warning', title: 'Could not start', sub: e.message });
  }
}

const isRunning = (s) => !!(s && s.setup && s.setup.state === 'running');
// Hold a message until setup ends. Returns true if it was queued.
// A failed setup holds them too, until you retry or skip it.
function hold(s, text, images, unattended = false, auto = null) {
  if (!s.setup || !(s.setup.state === 'running' || s.setup.state === 'failed')) return false;
  if (!s.worktree || s.worktree.removed) return false;
  (s.setupQueue || (s.setupQueue = [])).push({ text, images, unattended: !!unattended, auto: auto || null });
  store.save();
  return true;
}

function cancel(id) {
  const j = runningJobs.get(id);
  if (j) {
    runningJobs.delete(id);
    j.cancel();
  }
}
// The buttons on a failed (or running) setup: retry, or go on without it.
function act(s, action) {
  if (!s.setup) throw new Error('This chat has no worktree setup');
  if (action === 'retry') {
    if (!s.worktree || s.worktree.removed) throw new Error('This chat’s worktree was removed');
    start(s);
    return s;
  }
  if (action === 'skip') {
    cancel(s.id);
    s.setup.state = 'skipped';
    s.status = 'ready';
    flush(s);
    store.save();
    deps.changed(s);
    return s;
  }
  throw new Error('Unknown setup action');
}

module.exports = { init, start, hold, act, cancel, isRunning, needed, copyFiles, recipeOf };
