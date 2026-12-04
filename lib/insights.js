'use strict';
// Prompt Miner: asks Claude to read a session's transcript and write (1) the six insight
// cards in the left column and (2) up to two suggestion cards for the chat itself
// (save to CLAUDE.md, a loose end, a next step). One structured-output call per turn.

const store = require('./store');
const { claudeJson } = require('./claude-json');

const config = require('./config');
// Model, time limit, transcript size and auto-run come from Settings (lib/config.js).
// Long chats keep every user message and the most recent assistant text; the prompt
// says when older replies were left out.

// The six cards, in display order. Keys are what the model fills in.
const CARDS = [
  { key: 'learn', dot: 'green', title: 'The one thing to learn' },
  { key: 'todo', dot: 'tool', title: 'The one thing to do', canBeDone: true },
  { key: 'meant', dot: 'blue', title: 'What your message meant' },
  { key: 'why', dot: 'blue', title: 'Why did you have to say it?' },
  { key: 'change', dot: 'orange', title: 'What should change?', canBeDone: true },
  { key: 'claudemd', dot: 'orange', title: 'Should CLAUDE.md change?', canBeDone: true },
];
const SUGGESTION_TYPES = ['claude_md', 'follow_up', 'next_step'];

const card = (done) => ({
  type: 'object',
  additionalProperties: false,
  properties: done ? { body: { type: 'string' }, done: { type: 'boolean' } } : { body: { type: 'string' } },
  required: done ? ['body', 'done'] : ['body'],
});
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...Object.fromEntries(CARDS.map((c) => [c.key, card(!!c.canBeDone)])),
    suggestions: {
      type: 'array',
      maxItems: 2,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          type: { type: 'string', enum: SUGGESTION_TYPES },
          title: { type: 'string' },
          detail: { type: 'string' },
          prompt: { type: 'string' },
        },
        required: ['type', 'title', 'detail', 'prompt'],
      },
    },
  },
  required: [...CARDS.map((c) => c.key), 'suggestions'],
};

const INSTRUCTIONS = `You are the Prompt Miner in a coding IDE. You read one chat between a developer ("You") and Claude Code ("Claude") and write six short insight cards that help the developer prompt better and remember why the chat exists, plus at most two suggestion cards.

Write to the developer as "you". Each card body is one or two plain sentences, at most 30 words. Base everything only on the transcript; do not invent work that is not in it.

Cards:
- learn: the single most useful takeaway from this chat, about the problem or about how the developer works with Claude.
- todo: the single most important next action. Set done to true only if the transcript shows it was already completed, and then start the body with "Done: ".
- meant: what the developer's latest message was really asking for, restated clearly and precisely.
- why: why the developer had to say it: what was missing, unclear or drifting that made the message necessary (for example the app, earlier replies or the docs did not show it). If nothing was missing, say what the message added.
- change: what should change in the code, app or workflow so this does not need saying again. Set done to true only if the transcript shows that change was made, and then start the body with "Done: ".
- claudemd: whether the project's CLAUDE.md (standing instructions for Claude) should change, and how. If it should not, say so and why. Set done to true only if the transcript shows CLAUDE.md was edited, and then start the body with "Done: ".

Suggestions: zero, one or two, only when clearly useful right now; an empty list is normal. Each has a short title (at most 8 words), a detail line (at most 20 words) and a prompt: the exact message that will be sent to Claude if the developer accepts.
- claude_md: the developer stated or repeated a lasting preference or rule that CLAUDE.md does not yet hold. prompt asks Claude to add that rule to the project's CLAUDE.md, quoting the rule.
- follow_up: a loose end or side task came up that belongs in its own chat. prompt is a self-contained opening message for a new chat: what to do, why, and the files or context it needs.
- next_step: the obvious next thing to ask Claude in this chat. prompt is that message, written as the developer would write it.
Do not suggest something the transcript shows is already done, and do not repeat the todo card as a next_step unless Claude can do it.`;

function renderTranscript(s) {
  const lines = [];
  for (const t of s.transcript) {
    if (t.kind === 'user') lines.push({ keep: true, text: `You: ${t.text}${t.images && t.images.length ? ` [${t.images.length} image${t.images.length === 1 ? '' : 's'} attached]` : ''}` });
    else if (t.kind === 'approval' && t.state !== 'pending') lines.push({ keep: false, text: `[Claude asked to use ${t.tool} (${t.summary}); you ${t.state === 'denied' ? 'denied it' : t.state === 'expired' ? 'did not answer' : 'allowed it'}]` });
    else if (t.kind === 'assistant') lines.push({ keep: false, text: `Claude: ${t.text}` });
    else if (t.kind === 'steps') lines.push({ keep: false, text: `[Claude ${t.label.toLowerCase()}: ${t.items.join('; ')}]` });
    else if (t.kind === 'diff') lines.push({ keep: false, text: `[Claude changed ${t.file}]` });
    else if (t.kind === 'warning') lines.push({ keep: false, text: `[Notice: ${t.title}]` });
    else if (t.kind === 'suggestion' && t.state === 'accepted') lines.push({ keep: false, text: `[You accepted the suggestion: ${t.title}]` });
  }
  let total = lines.reduce((n, l) => n + l.text.length + 1, 0);
  let dropped = 0;
  // Drop the oldest non-user lines first until the transcript fits.
  const maxChars = config.get('insightsMaxChars');
  for (let i = 0; i < lines.length && total > maxChars; i++) {
    if (lines[i].keep) continue;
    total -= lines[i].text.length + 1;
    lines[i].text = null;
    dropped++;
  }
  const body = lines.filter((l) => l.text !== null).map((l) => l.text).join('\n');
  return { body, dropped };
}

function buildPrompt(s) {
  const { body, dropped } = renderTranscript(s);
  const note = dropped ? `\n(${dropped} older Claude replies and steps were left out to fit; every message from you is included.)\n` : '';
  return `${INSTRUCTIONS}\n\nChat title: ${s.title}\nRepository: ${s.repo}\n${note}\n<transcript>\n${body}\n</transcript>`;
}

// Turn the model's object into the cards the UI renders.
function toCards(out) {
  return CARDS.map((c) => {
    const v = (out && out[c.key]) || {};
    let body = String(v.body || '').trim();
    const done = !!(c.canBeDone && v.done);
    if (done && !/^done\b/i.test(body)) body = `Done: ${body}`;
    return { dot: c.dot, title: c.title, body, done, doable: !!c.canBeDone };
  }).filter((c) => c.body);
}

function toSuggestions(out) {
  return ((out && out.suggestions) || [])
    .filter((x) => SUGGESTION_TYPES.includes(x.type) && String(x.prompt || '').trim() && String(x.title || '').trim())
    .slice(0, 2)
    .map((x) => ({ type: x.type, title: x.title.trim(), detail: String(x.detail || '').trim(), prompt: x.prompt.trim() }));
}

function demoOutput(s) {
  const users = s.transcript.filter((t) => t.kind === 'user');
  const last = users[users.length - 1];
  return {
    learn: { body: 'Demo mode: start the server without DEMO=1 to have Claude write these cards.' },
    todo: { body: 'Reply to Claude’s open question.', done: false },
    meant: { body: last ? `You asked: “${last.text.slice(0, 120)}”` : 'No message yet.' },
    why: { body: 'Demo summary; no model was called.' },
    change: { body: 'Nothing yet.', done: false },
    claudemd: { body: 'No change suggested in demo mode.', done: false },
    suggestions: [{ type: 'next_step', title: 'Run the tests', detail: 'Demo suggestion: check the change before moving on.', prompt: 'Run the test suite and tell me what fails.' }],
  };
}

const inflight = new Map(); // session id -> child
const again = new Set(); // sessions that changed while a run was in flight
let emit = () => {};
let suggestions = null; // set by suggest.js to avoid a require cycle
function onChange(fn) {
  emit = fn;
}
function useSuggestions(mod) {
  suggestions = mod;
}

function set(s, patch) {
  Object.assign(s, patch);
  store.save();
  emit(s);
}

// Generate cards for a session. Resolves when done; never throws (errors go on the session).
async function generate(id) {
  const s = store.get(id);
  if (!s || !s.transcript.some((t) => t.kind === 'user')) return s || null;
  if (inflight.has(id)) {
    again.add(id);
    return s;
  }
  const turns = s.transcript.filter((t) => t.kind === 'user').length;
  inflight.set(id, null);
  set(s, { insightsState: 'mining', insightsError: null });
  let out = null;
  let cost = 0;
  let error = null;
  try {
    if (config.get('demo') || s.demo) out = demoOutput(s); // demo chats never make paid calls
    else ({ data: out, cost } = await claudeJson({ prompt: buildPrompt(s), schema: SCHEMA, model: config.get('insightsModel'), timeoutMs: config.get('insightsTimeoutSec') * 1000, track: (c) => inflight.set(id, c) }));
  } catch (e) {
    error = e.message;
  }
  inflight.delete(id);
  const cur = store.get(id);
  if (cur) {
    const cards = out ? toCards(out) : [];
    if (!error && !cards.length) error = 'The summary came back empty';
    if (error) set(cur, { insightsState: 'error', insightsError: error });
    else {
      // If you sent another message meanwhile, its own run will suggest; these would land mid-turn.
      const nowTurns = cur.transcript.filter((t) => t.kind === 'user').length;
      if (suggestions && nowTurns === turns) suggestions.addFromInsights(cur, toSuggestions(out));
      set(cur, { insights: cards, insightsState: 'ready', insightsError: null, insightsAt: Date.now(), insightsTurns: turns, insightsCost: (cur.insightsCost || 0) + cost });
      require('./spend').record({ session: cur, kind: 'miner', usd: cost });
    }
  }
  if (again.delete(id)) return generate(id);
  return cur;
}

// Called when a turn ends. Skips seeded demo sessions, errored turns and repeats.
function afterTurn(s, { error } = {}) {
  if (!config.get('insightsAuto') || error || s.demo) return;
  const turns = s.transcript.filter((t) => t.kind === 'user').length;
  if (turns && turns !== s.insightsTurns) generate(s.id);
}

function stop(id) {
  inflight.get(id)?.kill('SIGTERM');
  again.delete(id);
}
function stopAll() {
  for (const c of inflight.values()) if (c) c.kill('SIGTERM');
}

module.exports = { generate, afterTurn, onChange, useSuggestions, stop, stopAll, buildPrompt, toCards, toSuggestions, renderTranscript, SCHEMA, CARDS };
