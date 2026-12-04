'use strict';
// Chats that wait on other chats: "start this one when chat 0012 merges" (or finishes its
// turn), for work that needs another chat's change first. The waiting chat keeps its first
// message and makes its worktree only when it starts, so the worktree has the merged change.
// Chains work: a chat that waits can itself be waited on.
//
// s.waitFor = { id, when: 'merged' | 'done', text, worktree, at }

const store = require('./store');

const WHEN = ['merged', 'done'];
const num = (x) => String(x.number).padStart(4, '0');
let deps = { start: async () => {}, changed: () => {} };
function init(d) {
  deps = { ...deps, ...d };
}

function set(s, { id, when, text, worktree }) {
  const target = store.get(String(id || ''));
  if (!target || target.id === s.id) throw new Error('Choose the chat to wait for');
  if (!WHEN.includes(when)) throw new Error('Wait for the other chat to merge, or to finish its turn');
  if (when === 'merged' && !(target.worktree && !target.worktree.removed)) throw new Error(`Chat ${num(target)} has no worktree to merge; wait for it to finish instead`);
  // No loops: the target must not (through others) wait for this chat.
  for (let x = target, n = 0; x && x.waitFor && n < 100; x = store.get(x.waitFor.id), n++) if (x.waitFor.id === s.id) throw new Error('That would make the chats wait for each other');
  text = String(text || '').trim();
  if (!text) throw new Error('Write the first message the chat sends when it starts');
  if (text.length > 50_000) throw new Error('That message is too long');
  s.waitFor = { id: target.id, number: target.number, when, text, worktree: !!worktree, at: Date.now() };
  s.transcript.push({ kind: 'note', text: `Waiting for chat ${num(target)} to ${when === 'merged' ? 'merge' : 'finish its turn'}; then this chat starts with your message.` });
  store.save();
  return s.waitFor;
}

const waiting = (id, when) => store.sessions().filter((x) => x.waitFor && x.waitFor.id === id && (!when || x.waitFor.when === when));

// Start one waiting chat now (its target did what it waited for, or you pressed Start now).
async function start(s, why) {
  const w = s.waitFor;
  if (!w) throw new Error('This chat is not waiting for another');
  delete s.waitFor;
  s.transcript.push({ kind: 'note', text: why });
  store.save();
  deps.changed(s);
  try {
    await deps.start(s, w);
  } catch (e) {
    // Keep the message so nothing is lost: wait again, with the reason.
    s.waitFor = { ...w, error: e.message };
    s.transcript.push({ kind: 'warning', title: 'Could not start', sub: e.message });
    store.save();
    deps.changed(s);
  }
}
function cancel(s) {
  if (!s.waitFor) return;
  s.transcript.push({ kind: 'note', text: `No longer waiting for chat ${String(s.waitFor.number).padStart(4, '0')}. Your message is in the box below.` });
  const text = s.waitFor.text;
  delete s.waitFor;
  store.save();
  return text;
}

// Hooks: a chat merged, or its turn ended.
function merged(s) {
  for (const x of waiting(s.id, 'merged')) start(x, `Chat ${num(s)} merged, so this chat starts now.`).catch(() => {});
}
function turnEnded(s, { error, stopped } = {}) {
  if (error || stopped || s.status === 'waiting' || s.needsApproval) return;
  for (const x of waiting(s.id, 'done')) start(x, `Chat ${num(s)} finished its turn, so this chat starts now.`).catch(() => {});
}
// The chat it waited for was deleted: say so; it stays waiting until you start or cancel it.
function removed(id) {
  for (const x of waiting(id)) {
    x.waitFor.gone = true;
    x.transcript.push({ kind: 'warning', title: `Chat ${String(x.waitFor.number).padStart(4, '0')} was deleted`, sub: 'Start this chat now, or cancel the wait.' });
    deps.changed(x);
  }
  store.save();
}

module.exports = { init, set, start, cancel, merged, turnEnded, removed, waiting, WHEN };
