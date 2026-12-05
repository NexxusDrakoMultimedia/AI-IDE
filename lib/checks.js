'use strict';
// Checks: the repository's test or lint command, run in a chat's folder after a turn that
// changed files. The result is tied to the exact state of the files it ran on (a git tree
// id plus HEAD), so the IDE knows when it is stale and Merge can warn.
//
// s.checks = { state: running | pass | fail | stale | error, command, tree, head, at, ms, code, log, auto }

const store = require('./store');
const repoconf = require('./repoconf');
const shell = require('./shell');
const snapshot = require('./snapshot');
const { gitx } = require('./git');

const MAX_PARALLEL = 2;
const queue = []; // session ids waiting for a slot
const active = new Map(); // session id → { cancel }
const rerun = new Map(); // id → { manual }: asked to run again while a run was under way
let deps = { send: () => {}, changed: () => {}, done: () => {} };
function init(d) {
  deps = { ...deps, ...d };
}

// The folder checks run in: the chat's worktree or repository top.
async function folderOf(s) {
  if (s.worktree && !s.worktree.removed) return s.worktree.path;
  return snapshot.topOf(s.cwd);
}
async function configFor(s) {
  const main = s.worktree && !s.worktree.removed ? (await repoconf.mainTop(s.worktree.base)) || s.worktree.base : await repoconf.mainTop(s.cwd);
  if (!main) return null;
  const c = repoconf.get(main).checks;
  return { main, ...c, command: c.command || '' };
}
// What the files look like now: the working tree's git tree id and HEAD.
async function stateOf(top) {
  const [tree, head] = await Promise.all([snapshot.currentTree(top).catch(() => null), gitx(top, ['rev-parse', '-q', '--verify', 'HEAD'], 5000)]);
  return { tree, head: head.ok ? head.out.trim() : null };
}

// After a turn: run the checks if they are set up, the files changed since the last run, and
// running them automatically is on; otherwise mark the old result stale.
async function afterTurn(s, { error } = {}) {
  if (error || s.demo) return;
  const cfg = await configFor(s);
  if (!cfg || !cfg.command) return;
  const top = await folderOf(s);
  if (!top) return;
  const now = await stateOf(top);
  if (s.checks && s.checks.tree === now.tree && s.checks.state !== 'stale') return; // the files are as they were checked (a commit alone changes nothing)
  if (!s.checks && s.baseSnapshot && s.baseSnapshot.tree === now.tree) return; // the chat has not changed anything yet
  if (cfg.auto) return request(s, { auto: true });
  if (s.checks && s.checks.state !== 'running') {
    s.checks.state = 'stale';
    store.save();
    deps.changed(s);
  }
}

function request(s, { auto = false } = {}) {
  if (active.has(s.id)) {
    // The files may have changed since this run started: run again when it ends.
    rerun.set(s.id, { manual: !auto || !!(rerun.get(s.id) || {}).manual });
    return;
  }
  if (!queue.includes(s.id)) queue.push(s.id);
  s.checks = { ...(s.checks || {}), state: 'running', queued: active.size >= MAX_PARALLEL, auto, at: Date.now() };
  store.save();
  deps.changed(s);
  pump();
}
function pump() {
  while (active.size < MAX_PARALLEL && queue.length) {
    const id = queue.shift();
    const s = store.get(id);
    if (s) runNow(s);
  }
}

async function runNow(s) {
  const placeholder = {
    cancelled: false,
    cancel() {
      this.cancelled = true;
    },
  };
  active.set(s.id, placeholder);
  try {
    const cfg = await configFor(s);
    const top = await folderOf(s);
    if (!store.get(s.id)) return;
    if (placeholder.cancelled) {
      s.checks = { ...(s.checks || {}), state: 'stale', queued: false, log: '[cancelled]' };
      return;
    }
    if (!cfg || !cfg.command || !top) {
      s.checks = { ...(s.checks || {}), state: 'error', log: 'No checks command is set for this repository.', at: Date.now() };
      return;
    }
    const before = await stateOf(top);
    if (!store.get(s.id)) return;
    if (placeholder.cancelled) {
      s.checks = { ...(s.checks || {}), state: 'stale', queued: false, log: '[cancelled]' };
      return;
    }
    s.checks = { ...s.checks, state: 'running', queued: false, command: cfg.command, startedAt: Date.now(), log: '' };
    deps.changed(s);
    const job = shell.run(cfg.command, top, { timeoutMs: cfg.timeoutSec * 1000 });
    active.set(s.id, job);
    const r = await job.promise;
    if (!store.get(s.id)) return;
    if (r.cancelled) {
      s.checks = { ...s.checks, state: 'stale', log: shell.tail(r.out, 200, 20_000) + '\n[cancelled]' };
      return;
    }
    const state = r.error ? 'error' : r.timedOut ? 'fail' : r.code === 0 ? 'pass' : 'fail';
    s.checks = { state, command: cfg.command, tree: before.tree, head: before.head, at: Date.now(), ms: r.ms, code: r.code, log: shell.tail(r.out, 300, 30_000) + (r.timedOut ? `\n[stopped after ${cfg.timeoutSec} seconds]` : '') + (r.error ? `\n${r.error}` : ''), auto: s.checks.auto };
    if (state === 'pass') s.checksFixes = 0;
    if (state === 'fail' && s.checks.auto && cfg.autoFix > (s.checksFixes || 0) && !(s.worktree && s.worktree.removed) && s.status !== 'closed') {
      s.checksFixes = (s.checksFixes || 0) + 1;
      s.transcript.push({ kind: 'note', text: `Checks failed; sending the failure to Claude automatically (${s.checksFixes} of ${cfg.autoFix}).` });
      try {
        await sendFailure(s);
      } catch (e) {
        // Keep the failed result; only the automatic fix could not be sent.
        s.checksFixes--;
        s.transcript.push({ kind: 'warning', text: `Could not send the checks failure to Claude: ${e.message}` });
      }
    }
  } catch (e) {
    s.checks = { ...(s.checks || {}), state: 'error', log: e.message, at: Date.now() };
  } finally {
    active.delete(s.id);
    const again = store.get(s.id) ? rerun.get(s.id) : null;
    rerun.delete(s.id);
    if (store.get(s.id)) {
      store.save();
      deps.changed(s);
    }
    const done = () => {
      if (!store.get(s.id) || isRunning(s.id)) return;
      try {
        Promise.resolve(deps.done(s)).catch(() => {});
      } catch {}
    };
    // A rerun that finds the files unchanged starts nothing: report this run as done then.
    // A rerun you asked for runs whatever the files and the auto setting; an automatic one
    // goes through afterTurn, which runs only when the files changed.
    if (again && again.manual) request(s);
    else if (again && s.checks && s.checks.state !== 'running') afterTurn(s).catch(() => {}).then(done);
    else done();
    pump();
  }
}

function failureMessage(s) {
  const c = s.checks || {};
  return `The checks (\`${c.command}\`) failed${c.code !== undefined && c.code !== null ? ` with exit code ${c.code}` : ''}. Find the cause and fix it, then make sure they pass. The end of the output:\n\n\`\`\`\n${shell.tail(c.log, 120, 10_000)}\n\`\`\``;
}
function sendFailure(s) {
  if (!s.checks || (s.checks.state !== 'fail' && s.checks.state !== 'error')) throw new Error('The checks have not failed');
  return deps.send(s.id, failureMessage(s));
}

function cancel(id) {
  rerun.delete(id);
  const i = queue.indexOf(id);
  if (i >= 0) queue.splice(i, 1);
  const j = active.get(id);
  if (j) j.cancel();
}

// For Merge: { ok, reason } — fine when no checks are set, or they passed on the files as they are now.
async function gate(s) {
  const cfg = await configFor(s);
  if (!cfg || !cfg.command) return { ok: true };
  const c = s.checks;
  // stale: running them again could pass (they did not fail on these files).
  if (!c || !c.state) return { ok: false, stale: true, reason: 'The checks have not run on this chat’s changes' };
  if (c.state === 'running') return { ok: false, reason: 'The checks are still running' };
  if (c.state !== 'pass') return c.state === 'stale' ? { ok: false, stale: true, reason: 'The checks have not run on the latest changes' } : { ok: false, reason: 'The checks failed' };
  const top = await folderOf(s);
  const now = top ? await stateOf(top) : {};
  if (now.tree !== c.tree) return { ok: false, stale: true, reason: 'The files changed since the checks passed' };
  return { ok: true };
}

// Pre-flight for Merge: run the checks on a temporary merge of the base branch and the chat's
// branch. { skipped } when no checks are set; { ok, conflict, log } otherwise.
async function preflight(s) {
  const cfg = await configFor(s);
  if (!cfg || !cfg.command) return { skipped: true, ok: true };
  const worktree = require('./worktree');
  const r = await worktree.withTempMerge(s.worktree, async (dir) => {
    const out = await shell.run(cfg.command, dir, { timeoutMs: cfg.timeoutSec * 1000 }).promise;
    const ok = !out.error && !out.timedOut && out.code === 0;
    return { ok, code: out.code, command: cfg.command, log: shell.tail(out.out, 60, 6000) + (out.timedOut ? `\n[stopped after ${cfg.timeoutSec} seconds]` : '') + (out.error ? `\n${out.error}` : '') };
  });
  if (r.conflict) return { ok: false, conflict: true, files: r.files, log: r.error };
  return r;
}

const isRunning = (id) => active.has(id) || queue.includes(id);
module.exports = { init, afterTurn, request, sendFailure, failureMessage, cancel, gate, preflight, isRunning, configFor };
