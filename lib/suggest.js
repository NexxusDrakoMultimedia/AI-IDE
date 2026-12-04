'use strict';
// Suggestion cards shown inline in a chat. Kinds:
//   new_topic  – your message belongs in its own chat (checked when you send it)
//   claude_md  – a lasting preference worth saving to CLAUDE.md   (from the Prompt Miner)
//   follow_up  – a loose end that deserves its own chat             (from the Prompt Miner)
//   next_step  – the obvious next message to send                   (from the Prompt Miner)
//   compact    – context is past the threshold                      (rule)
// Each card is a transcript item { kind: 'suggestion', id, type, state: open|accepted|dismissed|expired }.

const crypto = require('crypto');
const store = require('./store');
const { claudeJson } = require('./claude-json');
const { repoInfo } = require('./git');
const P = require('./parse');

const config = require('./config');
// On/off switches, models and the compact threshold come from Settings (lib/config.js).
const RECENT_CHARS = 24_000;

let emit = () => {};
let runner = null; // injected to avoid a require cycle
function onChange(fn) {
  emit = fn;
}
function useRunner(r) {
  runner = r;
}
const num = (s) => String(s.number).padStart(4, '0');

function touch(s) {
  store.save();
  emit(s);
}

// Insert after the item with id `afterId`, else at the end (before a trailing "Thinking").
function insert(s, item, afterId) {
  const t = s.transcript;
  let at = afterId ? t.findIndex((x) => x.id === afterId) + 1 : 0;
  if (at <= 0) {
    at = t.length;
    while (at > 0 && t[at - 1].kind === 'thinking') at--;
  }
  t.splice(at, 0, item);
}

function make(type, fields) {
  return { kind: 'suggestion', id: crypto.randomUUID(), type, state: 'open', at: Date.now(), ...fields };
}

/* ---------- new topic, checked as you send ---------- */

const TOPIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    new_topic: { type: 'boolean' },
    topic_title: { type: 'string' },
    reason: { type: 'string' },
    just_happened: { type: 'string' },
    worth_carrying: { type: 'array', maxItems: 4, items: { type: 'string' } },
    left_behind: { type: 'string' },
  },
  required: ['new_topic', 'topic_title', 'reason', 'just_happened', 'worth_carrying', 'left_behind'],
};

function topicPrompt(s, text) {
  let recent = '';
  for (let i = s.transcript.length - 1; i >= 0 && recent.length < RECENT_CHARS; i--) {
    const t = s.transcript[i];
    if (t.text === text && t.kind === 'user' && !recent) continue; // the new message itself
    if (t.kind === 'user') recent = `You: ${t.text}\n${recent}`;
    else if (t.kind === 'assistant') recent = `Claude: ${t.text}\n${recent}`;
    else if (t.kind === 'steps') recent = `[Claude ${t.label.toLowerCase()}: ${t.items.join('; ')}]\n${recent}`;
    else if (t.kind === 'note') recent = `[${t.text}]\n${recent}`;
  }
  return `You watch a developer's chat with Claude Code in an IDE. Decide whether the developer's NEW message starts a different topic that would be better handled in its own, fresh chat.

Say new_topic = true only when the new message is clearly unrelated to what this chat is for: a different feature, bug, app or errand. Follow-ups, clarifications, corrections, feedback on Claude's work, and related next steps in the same area are NOT new topics. When unsure, say false.

When new_topic is true, fill in a handoff brief for the new chat:
- topic_title: a short name for the new topic (at most 7 words).
- reason: one short sentence on why it is a separate topic.
- just_happened: one sentence on what was going on in this chat right before the message (for example a turn that was stopped), or "" if nothing relevant.
- worth_carrying: up to 4 short facts from this chat the new chat needs (file paths, logs, decisions). Empty if none.
- left_behind: open loose ends in this chat that will NOT be carried over, in a few words, or "".
When new_topic is false, return empty strings and an empty list.

Chat title: ${s.title}
Repository: ${s.repo}

<recent_chat>
${recent.trim()}
</recent_chat>

<new_message>
${text}
</new_message>`;
}

const topicInflight = new Map();

async function checkTopic(s, userItem) {
  // `s` is reassigned after the await to the stored session, in case it was deleted.
  if (!config.get('suggestTopic') || s.demo || config.get('demo')) return;
  const priorTurns = s.transcript.filter((t) => t.kind === 'user' && t !== userItem).length;
  if (!priorTurns || userItem.text.trim().startsWith('/')) return;
  topicInflight.get(s.id)?.kill('SIGTERM');
  let mine = null;
  try {
    const { data, cost } = await claudeJson({ prompt: topicPrompt(s, userItem.text), schema: TOPIC_SCHEMA, model: config.get('suggestModel') || config.get('insightsModel'), timeoutMs: 90_000, track: (c) => topicInflight.set(s.id, (mine = c)) });
    s = store.get(s.id);
    if (!s) return; // the chat was deleted meanwhile
    s.suggestCost = (s.suggestCost || 0) + cost;
    require('./spend').record({ session: s, kind: 'topic', usd: cost });
    if (!data.new_topic || !data.topic_title.trim() || !isLatest(s, userItem)) return touch(s);
    const repo = s.cwd ? await repoInfo(s.cwd) : null;
    if (!store.get(s.id) || !isLatest(s, userItem)) return;
    insert(
      s,
      make('new_topic', {
        title: data.topic_title.trim(),
        detail: data.reason.trim(),
        forItem: userItem.id,
        brief: {
          from: { number: s.number, title: s.title },
          ask: userItem.text,
          justHappened: data.just_happened.trim(),
          carry: data.worth_carrying.map((x) => x.trim()).filter(Boolean),
          repo: repo ? { name: repo.name, build: repo.build, uncommitted: repo.uncommitted.length } : null,
          leftBehind: data.left_behind.trim(),
        },
      }),
      userItem.id
    );
    touch(s);
  } catch {
    // A failed check just means no card; the turn itself is unaffected.
  } finally {
    if (mine && topicInflight.get(s.id) === mine) topicInflight.delete(s.id);
  }
}

// Is this still the newest message you sent in the chat?
function isLatest(s, userItem) {
  const users = s.transcript.filter((t) => t.kind === 'user');
  return users.length > 0 && users[users.length - 1].id === userItem.id;
}

// Cancel background checks for a chat (on delete) or for every chat (on shutdown).
function stop(id) {
  topicInflight.get(id)?.kill('SIGTERM');
  topicInflight.delete(id);
}
function stopAll() {
  for (const id of [...topicInflight.keys()]) stop(id);
}

// The first message of the new chat.
function briefText(b) {
  const lines = [`Picking up from session ${String(b.from.number).padStart(4, '0')} (${b.from.title}). Your ask: "${b.ask}"`];
  if (b.justHappened) lines.push(`- Just happened: ${b.justHappened}`);
  if (b.carry && b.carry.length) lines.push(`- Worth carrying over: ${b.carry.join('; ')}`);
  if (b.repo) lines.push(`- Repo: ${b.repo.name}, Build ${b.repo.build}, ${b.repo.uncommitted ? `${b.repo.uncommitted} uncommitted file${b.repo.uncommitted === 1 ? '' : 's'}` : 'clean'}`);
  if (b.leftBehind) lines.push(`- Left behind there: ${b.leftBehind}; not carried over`);
  return lines.join('\n');
}

/* ---------- from the Prompt Miner ---------- */

function addFromInsights(s, list) {
  const types = new Set(['claude_md', 'follow_up', 'next_step']);
  // Older open cards of these kinds are replaced by the fresh set.
  for (const t of s.transcript) if (t.kind === 'suggestion' && types.has(t.type) && t.state === 'open') t.state = 'expired';
  const seen = new Set(s.transcript.filter((t) => t.kind === 'suggestion').map((t) => `${t.type}:${t.title.toLowerCase()}`));
  // A new-topic card already offers to move the latest message; a loose end would repeat it.
  const users = s.transcript.filter((t) => t.kind === 'user');
  const lastUser = users[users.length - 1];
  const topicCard = lastUser && s.transcript.some((t) => t.kind === 'suggestion' && t.type === 'new_topic' && t.forItem === lastUser.id);
  const enabled = { claude_md: config.get('suggestClaudeMd'), follow_up: config.get('suggestFollowUp'), next_step: config.get('suggestNextStep') };
  for (const x of list) {
    if (!enabled[x.type]) continue;
    if (topicCard && x.type === 'follow_up') continue;
    const key = `${x.type}:${x.title.toLowerCase()}`;
    if (seen.has(key)) continue; // never re-offer a card you already saw
    seen.add(key);
    insert(s, make(x.type, { title: x.title, detail: x.detail, prompt: x.prompt }));
  }
}

/* ---------- rules ---------- */

function afterTurn(s) {
  const ratio = s.context.used / s.context.total;
  if (!config.get('suggestCompact') || ratio < config.get('compactAtPct') / 100) return;
  const turns = s.transcript.filter((t) => t.kind === 'user').length;
  const last = [...s.transcript].reverse().find((t) => t.kind === 'suggestion' && t.type === 'compact');
  if (last && (last.state === 'open' || turns - (last.turn || 0) < 5)) return;
  insert(
    s,
    make('compact', {
      title: `Context is at ${Math.round(ratio * 100)}%`,
      detail: 'Compacting summarizes the chat so far and frees room, keeping replies fast and focused.',
      turn: turns,
    })
  );
  touch(s);
}

/* ---------- actions ---------- */

// Returns { session } with the session to open, if any. Throws Error with a message to show.
async function act(s, id, action, opts = {}) {
  const card = s.transcript.find((t) => t.kind === 'suggestion' && t.id === id);
  if (!card) throw new Error('No such suggestion');
  if (card.state !== 'open') throw new Error('That suggestion was already handled');
  if (action === 'dismiss') {
    card.state = 'dismissed';
    touch(s);
    return {};
  }
  if (action !== 'accept') throw new Error('Unknown action');

  const busy = runner.isRunning(s.id);
  if (busy && card.type !== 'new_topic' && card.type !== 'follow_up') throw new Error('Claude is still working in this chat. Try again when the turn ends.');
  // Claim the card before any await so a second click cannot accept it again.
  card.state = 'accepting';
  let session = null;
  try {
    if (card.type === 'new_topic' || card.type === 'follow_up') {
      // Stop the running turn only when it is the turn for the message this card is about.
      if (card.type === 'new_topic' && busy && opts.stopTurn !== false && isLatest(s, { id: card.forItem })) {
        runner.stop(s.id);
        await new Promise((r) => setTimeout(r, 300));
      }
      const text = card.type === 'new_topic' ? briefText(card.brief) : card.prompt;
      session = store.create({ title: P.short(card.title, 70), cwd: s.worktree ? s.worktree.baseCwd : s.cwd, repo: s.repo, icon: card.type === 'new_topic' ? '🔀' : '🧵', parentId: null });
      if (s.demo) session.demo = true; // demo chats never start real (paid) turns
      runner.send(session.id, text);
    card.movedTo = { id: session.id, number: session.number };
      s.transcript.push({ kind: 'note', text: card.type === 'new_topic' ? `Moved “${card.title}” to ${num(session)}` : `Started “${card.title}” in ${num(session)}` });
    } else {
      runner.send(s.id, card.type === 'compact' ? '/compact' : card.prompt);
    }
  } catch (e) {
    card.state = 'open';
    touch(s);
    throw e;
  }
  card.state = 'accepted';
  touch(s);
  return { session };
}

module.exports = { checkTopic, addFromInsights, afterTurn, act, briefText, topicPrompt, insert, isLatest, stop, stopAll, onChange, useRunner, TOPIC_SCHEMA };
