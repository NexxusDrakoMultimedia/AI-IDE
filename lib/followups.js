'use strict';
// Follow-ups: messages lined up for a chat, kept on the server so they survive closing the tab
// and show on every device. Each waits for its condition, then goes to Claude as a new turn:
//   turn    when the current turn ends well (not stopped, failed, or asking you something)
//   checks  when the repository's checks pass on the chat's files as they are then
//   you     when the turn ends well, and then waits for you to press Resume (a playbook's
//           checkpoint: read the plan, then go on)
// Besides messages, a playbook queues steps the IDE does itself (kind):
//   review  run the second look; blocking notes pause the queue
//   pr      push the branch and open a draft pull request
// If a turn fails, is stopped or asks a question, the queue pauses with the reason until you
// resume it, so it never piles on top of a problem.
//
// s.followups = [{ id, text, when, at, kind?, playbook? }], s.followupsPaused = null | reason

const crypto = require('crypto');
const store = require('./store');

const MAX = 20;
const WHEN = ['turn', 'checks', 'you'];
const KINDS = ['message', 'review', 'pr'];
const STEP_NAMES = { review: 'Second look', pr: 'Open the pull request' };
const stepName = (f) => (f.kind && f.kind !== 'message' ? STEP_NAMES[f.kind] : `send “${f.text.replace(/\s+/g, ' ').slice(0, 60)}${f.text.length > 60 ? '…' : ''}”`);
// checksGate(s) → { ok, reason }: ok when no checks are set up or they passed on the files as
// they are now. checksRunning(id): a run is queued or under way.
// runChecks(s): start a checks run (its end calls checksDone).
// step(s, kind) → { ok, text } runs a review or pr step.
let deps = { send: () => {}, changed: () => {}, isRunning: () => false, checksGate: async () => ({ ok: true }), checksRunning: () => false, runChecks: null, step: null };
function init(d) {
  deps = { ...deps, ...d };
}

function list(s) {
  if (!Array.isArray(s.followups)) s.followups = [];
  return s.followups;
}
function add(s, text, when = 'turn', { kind = 'message', playbook = null } = {}) {
  if (!KINDS.includes(kind)) throw new Error('Unknown step');
  text = kind === 'message' ? String(text || '').trim() : STEP_NAMES[kind];
  if (!text) throw new Error('Write the message to send later');
  if (text.length > 20_000) throw new Error('That message is too long');
  if (!WHEN.includes(when)) throw new Error('Send it after the turn, after the checks pass, or when you resume');
  if (list(s).length >= MAX) throw new Error(`At most ${MAX} follow-ups per chat`);
  const f = { id: crypto.randomUUID().slice(0, 8), text, when, at: Date.now(), ...(kind !== 'message' ? { kind } : {}), ...(playbook ? { playbook } : {}) };
  s.followups.push(f);
  store.save();
  // Nothing running and nothing to wait for: a "turn" follow-up can go now.
  setImmediate(() => maybeSend(s, 'added').catch(() => {}));
  return f;
}
function find(s, id) {
  const f = list(s).find((x) => x.id === id);
  if (!f) throw new Error('That follow-up is gone (already sent or removed)');
  return f;
}
function edit(s, id, { text, when }) {
  const f = find(s, id);
  if (text !== undefined && f.kind && f.kind !== 'message') throw new Error('This step has no text to edit');
  if (text !== undefined) {
    text = String(text).trim();
    if (!text) throw new Error('A follow-up cannot be empty; remove it instead');
    if (text.length > 20_000) throw new Error('That message is too long');
    f.text = text;
  }
  if (when !== undefined) {
    if (!WHEN.includes(when)) throw new Error('Send it after the turn, after the checks pass, or when you resume');
    f.when = when;
  }
  store.save();
  return f;
}
function remove(s, id) {
  find(s, id);
  s.followups = list(s).filter((x) => x.id !== id);
  if (!s.followups.length) s.followupsPaused = null;
  store.save();
}
function move(s, id, dir) {
  const l = list(s);
  const i = l.findIndex((x) => x.id === id);
  if (i < 0) throw new Error('That follow-up is gone');
  const j = Math.max(0, Math.min(l.length - 1, i + (dir === 'up' ? -1 : 1)));
  [l[i], l[j]] = [l[j], l[i]];
  store.save();
}
function clear(s) {
  s.followups = [];
  s.followupsPaused = null;
  store.save();
}
function resume(s) {
  s.followupsPaused = null;
  store.save();
  return maybeSend(s, 'resumed');
}
function pause(s, reason) {
  // Keep the first reason: it says what stopped the queue (Stop everything, then the turn end).
  if (!list(s).length || s.followupsPaused) return;
  s.followupsPaused = reason;
  store.save();
  deps.changed(s);
}

// Send the next follow-up if its condition holds. why: 'turn' | 'checks' | 'added' | 'resumed'.
// checksPass: the checks just passed on the current files.
async function maybeSend(s, why) {
  if (!store.get(s.id)) return false;
  const next = list(s)[0];
  if (!next || s.followupsPaused || deps.isRunning(s.id) || s.status === 'working' || s.archived || stepping.has(s.id)) return false;
  if (s.needsApproval) return false;
  if (next.when === 'checks') {
    // Wait for a run under way; then the checks must have passed on the files as they are.
    // No checks set up: it behaves like "after the turn".
    if (deps.checksRunning(s.id)) return false;
    const g = await deps.checksGate(s).catch((e) => ({ ok: false, reason: e.message }));
    if (!g.ok) {
      // Not run on these files yet: run them, and send when they pass.
      if (g.stale && why !== 'checks' && deps.runChecks) {
        deps.runChecks(s);
        return false;
      }
      // Also when it was added after the checks already failed: say why it is waiting.
      pause(s, `${g.reason}; the follow-up waits for checks that pass`);
      return false;
    }
  }
  if (!store.get(s.id) || list(s)[0] !== next || deps.isRunning(s.id) || stepping.has(s.id)) return false;
  // A checkpoint: the turn before it ended well; now it waits for you.
  if (next.when === 'you' && why !== 'resumed') {
    pause(s, `Waiting for you: check the last reply, then Resume to ${stepName(next)}`);
    return false;
  }
  s.followups.shift();
  store.save();
  if (next.kind && next.kind !== 'message') return runStep(s, next);
  try {
    s.transcript.push({ kind: 'note', text: `Sending your follow-up${next.when === 'checks' ? ' now that the checks pass' : ''}.` });
    await deps.send(s.id, next.text);
  } catch (e) {
    // Put it back and pause, so nothing typed is lost.
    s.followups.unshift(next);
    s.followupsPaused = `Could not send: ${e.message}`;
    store.save();
  }
  deps.changed(s);
  return true;
}

// A step the IDE does itself (second look, pull request). On success the next item goes at
// once; on failure the step goes back on the queue, which pauses with the reason.
const stepping = new Set();
async function runStep(s, next) {
  stepping.add(s.id);
  s.transcript.push({ kind: 'note', text: `${next.playbook ? `Playbook “${next.playbook}”: ` : ''}${STEP_NAMES[next.kind]}…` });
  deps.changed(s);
  let ok = false;
  try {
    if (!deps.step) throw new Error('Steps are not available');
    const r = await deps.step(s, next.kind);
    if (!store.get(s.id)) return true;
    if (r && r.text) s.transcript.push({ kind: 'note', text: r.text });
    ok = !!(r && r.ok);
    if (!ok) {
      list(s).unshift(next);
      pause(s, (r && r.reason) || `${STEP_NAMES[next.kind]} did not pass`);
    }
  } catch (e) {
    if (!store.get(s.id)) return true;
    list(s).unshift(next);
    pause(s, `${STEP_NAMES[next.kind]}: ${e.message}`);
  } finally {
    stepping.delete(s.id);
  }
  store.save();
  deps.changed(s);
  if (ok) setImmediate(() => maybeSend(s, 'step').catch(() => {}));
  return true;
}

// After every turn, once the checks it starts (if any) are queued.
function turnEnded(s, { error, stopped } = {}) {
  if (!list(s).length) return;
  if (stopped) return pause(s, 'The turn was stopped');
  if (error) return pause(s, 'The turn ended with an error');
  // Only a watchdog card from this turn counts: an old one the user moved past stays unresolved.
  const last = s.transcript.map((t) => t.kind).lastIndexOf('user');
  if (s.transcript.some((t, i) => i > last && t.kind === 'watchdog' && !t.resolved)) return pause(s, 'The watchdog stopped the turn');
  if (s.status === 'waiting' || s.questions || s.choice) return pause(s, 'Claude asked you something');
  return maybeSend(s, 'turn');
}
// After every checks run.
function checksDone(s) {
  if (!list(s).length || list(s)[0].when !== 'checks') return;
  if (s.checks && s.checks.state === 'pass') return maybeSend(s, 'checks');
  if (s.checks && (s.checks.state === 'fail' || s.checks.state === 'error') && !deps.isRunning(s.id)) pause(s, 'The checks failed');
  // The files changed after the run and the checks will not run again by themselves.
  else if (s.checks && s.checks.state === 'stale' && !deps.isRunning(s.id) && !deps.checksRunning(s.id)) pause(s, 'The files changed after the checks ran; run them again');
}

module.exports = { init, add, edit, remove, move, clear, resume, turnEnded, checksDone, maybeSend, list, stepName, MAX, WHEN, KINDS };
