'use strict';
// Batches: several tasks started at once as separate chats, with at most `concurrency` of a
// batch working at a time. The rest wait as queued chats and start as others finish a turn.
//
// s.batch = { group, index, state: queued | started | done, text, concurrency, held, playbook? }
// With playbook ({ id, name }), text is the task given to it rather than a single message.

const store = require('./store');

let deps = { start: () => {}, changed: () => {}, isActive: () => false };
function init(d) {
  deps = { ...deps, ...d };
}

const MAX_TASKS = 30;
// A pasted markdown checklist or plain lines, one task each.
function parseTasks(text) {
  return String(text || '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '').replace(/^\s*\[[ xX]\]\s+/, '').trim())
    .filter(Boolean);
}

function members(group) {
  return store.sessions().filter((s) => s.batch && s.batch.group === group).sort((a, b) => a.batch.index - b.batch.index);
}
// Working on its first task: started, its turn not ended, and its setup not failed.
const active = (s) => s.batch.state === 'started' && !(s.setup && s.setup.state === 'failed');

function pump() {
  const groups = new Set(store.sessions().filter((s) => s.batch && s.batch.state === 'queued').map((s) => s.batch.group));
  for (const g of groups) {
    const all = members(g);
    let free = (all[0].batch.concurrency || 2) - all.filter(active).length;
    for (const s of all) {
      if (free <= 0) break;
      if (s.batch.state !== 'queued' || s.batch.held || s.archived || s.status === 'closed') continue;
      s.batch.state = 'started';
      s.batch.startedAt = Date.now();
      free--;
      store.save();
      if (!launch(s)) free++;
    }
  }
}

// After a turn: a started batch chat has done its first task, which frees its slot.
function turnEnded(s, info = {}) {
  if (s.batch && s.batch.state === 'started') {
    // A refused turn never ran: the member is failed, not done.
    s.batch.state = info.blocked ? 'failed' : 'done';
    store.save();
    deps.changed(s);
  }
  pump();
}

// Stop everything: queued chats wait until you resume them.
function holdAll() {
  const held = [];
  for (const s of store.sessions()) {
    if (s.batch && s.batch.state === 'queued' && !s.batch.held) {
      s.batch.held = true;
      held.push(s);
      deps.changed(s);
    }
  }
  store.save();
  return held;
}
function resume(group) {
  for (const s of store.sessions()) {
    if (s.batch && s.batch.held && (!group || s.batch.group === group)) {
      s.batch.held = false;
      deps.changed(s);
    }
  }
  store.save();
  pump();
}
// Start a chat's task. Starting may fail now or later (it can wait on a git lookup); either
// way the chat is done in the batch and its slot goes to the next task.
function launch(s) {
  const failed = (e) => {
    s.transcript.push({ kind: 'warning', title: 'Could not start', sub: e.message });
    s.batch.state = 'done';
    store.save();
    deps.changed(s);
  };
  try {
    const p = deps.start(s, s.batch.text, s.batch.playbook);
    if (p && typeof p.then === 'function') p.catch((e) => (failed(e), pump()));
  } catch (e) {
    failed(e);
    return false;
  }
  deps.changed(s);
  return true;
}
// Start one queued chat now, outside the limit.
function startNow(s) {
  if (!s.batch || s.batch.state !== 'queued') throw new Error('This chat is not waiting in a batch');
  s.batch.state = 'started';
  s.batch.startedAt = Date.now();
  store.save();
  launch(s);
}

module.exports = { init, parseTasks, pump, turnEnded, holdAll, resume, startNow, members, MAX_TASKS };
