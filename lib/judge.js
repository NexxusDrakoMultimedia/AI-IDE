'use strict';
// Best of N: after a compare (the same task in two to four worktrees, on different models or
// the same model several times), a judge model reads every attempt's changes against the task
// and ranks them. The attempts are shown to it as A, B, C, D, never by model, so a model's
// name cannot sway it. You still choose: "Keep this one" merges and removes the others.
//
// store.judges[group] = { state, at, model, winner, summary, attempts: { [chatId]: { label, rank, score, strengths, weaknesses } }, cost, error }

const config = require('./config');
const store = require('./store');
const spend = require('./spend');
const secrets = require('./secrets');
const review = require('./review');
const { claudeJson } = require('./claude-json');

const LABELS = ['A', 'B', 'C', 'D'];
const PER_ATTEMPT = 25_000;
const running = new Set();

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attempts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { label: { type: 'string', enum: LABELS }, score: { type: 'integer', minimum: 1, maximum: 10 }, strengths: { type: 'string' }, weaknesses: { type: 'string' } },
        required: ['label', 'score', 'strengths', 'weaknesses'],
      },
    },
    winner: { type: 'string', enum: [...LABELS, 'none'] },
    summary: { type: 'string' },
  },
  required: ['attempts', 'winner', 'summary'],
};

const chatsOf = (group) => store.sessions().filter((s) => s.compare && s.compare.group === group).sort((a, b) => a.number - b.number);

function promptFor(task, parts) {
  return `Several AI coding agents each got the same task, in their own copy of the repository. Judge which attempt is best to merge. Weigh, in this order: does it do what the task asks (fully, without unrequested changes); is it correct (bugs, edge cases, error handling); are there tests and do they test the change; is it simple and consistent with the code around it. An attempt with no changes, or one that is clearly broken, scores low. Score each 1 to 10, name its main strengths and weaknesses in a sentence or two each, and pick a winner, or "none" if no attempt should be merged.

The task:
<task>
${secrets.redact(task)}
</task>

${parts.map((p) => `<attempt label="${p.label}">\nIts final reply: ${secrets.redact(p.reply || '(none)').slice(0, 2000)}\n\nIts changes (${p.files} file${p.files === 1 ? '' : 's'}):\n${p.text || '(no changes)'}${p.truncated ? '\n[diff truncated]' : ''}\n</attempt>`).join('\n\n')}`;
}

// Throws when the chats cannot be judged now, before anything starts.
function check(group) {
  const chats = chatsOf(group);
  if (chats.length < 2) throw new Error('A compare needs at least two chats to judge');
  if (running.has(group)) throw new Error('The judge is already reading these');
  if (config.get('demo') || chats.some((s) => s.demo)) throw new Error('The judge needs Claude Code; it is off in demo mode');
  const busy = chats.filter((s) => s.status === 'working' || s.needsApproval);
  if (busy.length) throw new Error(`Wait for ${busy.map((s) => String(s.number).padStart(4, '0')).join(', ')} to finish first`);
  return chats;
}

async function run(group) {
  const chats = check(group);
  const st = store.load();
  st.judges ||= {};
  const model = config.get('reviewModel') || config.get('insightsModel');
  st.judges[group] = { state: 'running', at: Date.now(), model };
  // Keep the newest 50 judgments.
  for (const k of Object.keys(st.judges).sort((a, b) => (st.judges[a].at || 0) - (st.judges[b].at || 0)).slice(0, -50)) delete st.judges[k];
  store.save();
  running.add(group);
  try {
    const parts = [];
    for (const [i, s] of chats.entries()) {
      let c = { text: '', files: [], truncated: false };
      try {
        c = await review.changesOf(s);
      } catch {}
      const reply = [...s.transcript].reverse().find((t) => t.kind === 'assistant');
      parts.push({ label: LABELS[i], id: s.id, reply: reply && reply.text, files: c.files.length, text: c.text.slice(0, PER_ATTEMPT), truncated: c.truncated || c.text.length > PER_ATTEMPT });
    }
    const task = chats[0].transcript.find((t) => t.kind === 'user');
    const { data, cost } = await claudeJson({ prompt: promptFor((task && task.text) || chats[0].compare.text, parts), schema: SCHEMA, model, timeoutMs: 400_000 });
    const attempts = {};
    const scored = (Array.isArray(data.attempts) ? data.attempts : []).filter((a) => parts.some((p) => p.label === a.label));
    const ranked = [...scored].sort((a, b) => b.score - a.score);
    for (const a of scored) {
      const p = parts.find((x) => x.label === a.label);
      attempts[p.id] = { label: a.label, score: Math.max(1, Math.min(10, Number(a.score) || 1)), rank: ranked.indexOf(a) + 1, strengths: String(a.strengths || '').slice(0, 1000), weaknesses: String(a.weaknesses || '').slice(0, 1000) };
    }
    const win = parts.find((p) => p.label === data.winner);
    st.judges[group] = { state: 'done', at: Date.now(), model, winner: win ? win.id : null, summary: String(data.summary || '').slice(0, 2000), attempts, labels: Object.fromEntries(parts.map((p) => [p.id, p.label])), cost: cost || 0 };
    if (cost) {
      spend.record({ session: chats[0], kind: 'chat', usd: cost });
      chats[0].suggestCost = (chats[0].suggestCost || 0) + cost; // counted in the chat's cost, as reviews are
    }
    return st.judges[group];
  } catch (e) {
    st.judges[group] = { state: 'error', at: Date.now(), model, error: e.message };
    throw e;
  } finally {
    running.delete(group);
    store.save();
  }
}
// A judgment left "running" by a restart is reported as interrupted, so it can be run again.
function get(group) {
  const j = (store.load().judges || {})[group] || null;
  if (j && j.state === 'running' && !running.has(group)) return { ...j, state: 'error', error: 'The judge was interrupted (the IDE restarted). Run it again.' };
  return j;
}

module.exports = { run, check, get, promptFor, SCHEMA, LABELS };
