'use strict';
// Runs one Claude Code turn per message with `claude -p --output-format stream-json`,
// resuming the same Claude session each time, and folds the stream into transcript items.
// Falls back to a scripted demo turn when DEMO=1 or the CLI is missing.

const { spawn } = require('child_process');
const fs = require('fs');
const store = require('./store');
const P = require('./parse');
const insights = require('./insights');
const suggest = require('./suggest');
const crypto = require('crypto');

const config = require('./config');
const running = new Map(); // session id -> child process / demo timer

let emit = () => {};
function onChange(fn) {
  emit = fn;
}

function touch(s, patch = {}) {
  Object.assign(s, patch, { lastActivity: Date.now() });
  store.save();
  emit(s);
}

// Append to the open "steps" group at the end of the transcript, or start one.
function addStep(s, name, input) {
  const last = s.transcript[s.transcript.length - 1];
  const line = P.describeTool(name, input);
  const verb = P.toolVerb(name);
  if (last && last.kind === 'steps' && last.live) {
    last.items.push(line);
    last.verbs.push(verb);
    last.label = P.groupLabel(last.verbs);
  } else {
    s.transcript.push({ kind: 'steps', label: verb, verbs: [verb], items: [line], at: Date.now(), live: true });
  }
  const diff = P.diffFromTool(name, input, s.cwd);
  if (diff) s.transcript.push(diff);
}

function closeSteps(s) {
  for (const t of s.transcript) if (t.live) delete t.live;
}

function finishTurn(s, finalText, error) {
  closeSteps(s);
  s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
  if (error) s.transcript.push({ kind: 'warning', title: 'The turn stopped with an error', sub: P.short(error, 300) });
  const questions = P.countQuestions(finalText);
  const choice = P.extractChoice(finalText);
  const turns = s.transcript.filter((t) => t.kind === 'user');
  const lastAsk = turns[turns.length - 1];
  const stopped = s.transcript.some((t) => t.kind === 'note' && t.at === undefined && t.text === 'Stopped by you' && s.transcript.indexOf(t) > s.transcript.indexOf(lastAsk));
  if (lastAsk) lastAsk.done = !error && !stopped;
  touch(s, { status: questions || choice ? 'waiting' : 'ready', questions: Math.max(questions, choice ? 1 : 0), choice });
  if (!error && !stopped) suggest.afterTurn(s);
  insights.afterTurn(s, { error: error || stopped });
}

function send(id, text) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  if (running.has(id)) throw new Error('A turn is already running in this session');
  const userItem = { kind: 'user', id: crypto.randomUUID(), text, at: Date.now() };
  s.transcript.push(userItem);
  s.transcript.push({ kind: 'thinking', at: Date.now() });
  if (s.transcript.filter((t) => t.kind === 'user').length === 1 && s.title === 'New chat') s.title = P.short(text, 70);
  touch(s, { status: 'working', questions: 0, choice: null, closedAt: null });

  suggest.checkTopic(s, userItem);
  if (config.get('demo') || s.demo) return demoTurn(s, text);
  return claudeTurn(s, text);
}

function claudeTurn(s, text) {
  // The prompt goes on stdin, never argv, so text starting with '-' cannot be read as an option.
  const bin = config.get('claudeBin');
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', config.get('permissionMode')];
  if (s.claudeSessionId) args.push('--resume', s.claudeSessionId);
  if (config.get('chatModel')) args.push('--model', config.get('chatModel'));
  if (config.get('chatEffort')) args.push('--effort', config.get('chatEffort'));
  if (config.get('turnBudgetUsd') > 0) args.push('--max-budget-usd', String(config.get('turnBudgetUsd')));
  const cwd = s.cwd && fs.existsSync(s.cwd) ? s.cwd : process.cwd();

  let child;
  try {
    child = spawn(bin, args, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  } catch (e) {
    return finishTurn(s, '', `Could not start ${bin}: ${e.message}`);
  }
  running.set(s.id, child);

  let buf = '';
  let stderr = '';
  let finalText = '';
  let resultError = null;

  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      handleEvent(s, ev, (t) => (finalText = t), (e) => (resultError = e));
    }
  });
  child.stderr.on('data', (c) => (stderr += c).length > 8000 && (stderr = stderr.slice(-8000)));
  child.on('error', (e) => {
    running.delete(s.id);
    finishTurn(s, '', e.code === 'ENOENT' ? `${bin} was not found. Set Claude Code command in Settings, or turn on demo mode.` : e.message);
  });
  child.on('close', (code, signal) => {
    if (!running.has(s.id)) return;
    running.delete(s.id);
    const err = signal ? 'Stopped' : resultError || (code ? stderr.trim() || `claude exited with code ${code}` : null);
    if (signal) s.transcript.push({ kind: 'note', text: 'Stopped by you' });
    finishTurn(s, finalText, signal ? null : err);
  });
}

function handleEvent(s, ev, setFinal, setError) {
  if (ev.type === 'system' && ev.subtype === 'init') {
    s.claudeSessionId = ev.session_id || s.claudeSessionId;
    s.model = ev.model || s.model;
    if (Array.isArray(ev.hooks) && ev.hooks.length) s.transcript.push({ kind: 'hooks', count: ev.hooks.length, names: ev.hooks.slice(0, 5), at: Date.now() });
    return touch(s);
  }
  if (ev.type === 'system' && /hook/.test(ev.subtype || '')) {
    const last = s.transcript[s.transcript.length - 1];
    const name = ev.hook_name || ev.hook_event_name || 'hook';
    if (last && last.kind === 'hooks' && last.live) {
      last.count++;
      if (!last.names.includes(name) && last.names.length < 5) last.names.push(name);
    } else s.transcript.push({ kind: 'hooks', count: 1, names: [name], at: Date.now(), live: true });
    return touch(s);
  }
  if (ev.type === 'assistant' && ev.message) {
    const ctx = P.contextFromUsage(ev.message.usage);
    if (ctx && ctx.used) s.context = { ...s.context, ...ctx };
    for (const block of ev.message.content || []) {
      if (block.type === 'text' && block.text.trim()) {
        closeSteps(s);
        s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
        s.transcript.push({ kind: 'assistant', text: block.text, at: Date.now() });
        s.transcript.push({ kind: 'thinking', at: Date.now() });
        setFinal(block.text);
      } else if (block.type === 'tool_use') {
        s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
        addStep(s, block.name, block.input);
        s.transcript.push({ kind: 'thinking', at: Date.now() });
      }
    }
    return touch(s);
  }
  if (ev.type === 'result') {
    if (ev.session_id) s.claudeSessionId = ev.session_id;
    if (ev.is_error) setError(ev.result || ev.subtype || 'Claude reported an error');
    else if (ev.result) setFinal(ev.result);
    if (typeof ev.total_cost_usd === 'number') s.cost = (s.cost || 0) + ev.total_cost_usd;
  }
}

// Scripted turn for demo sessions and DEMO=1: shows steps, a diff and a reply.
function demoTurn(s, text) {
  const steps = [
    () => s.transcript.push({ kind: 'hooks', count: 3, names: ['Prompt check', 'Model', 'Fleet'], at: Date.now() }),
    () => addStep(s, 'Grep', { pattern: P.short(text, 30) }),
    () => addStep(s, 'Read', { file_path: 'src/app.js' }),
    () => addStep(s, 'Bash', { description: 'Run the test suite' }),
    () => {
      closeSteps(s);
      s.transcript.push({ kind: 'assistant', text: `Demo mode: here is how I would handle “${P.short(text, 80)}”. Start the server without DEMO=1 to run the real Claude Code CLI.`, at: Date.now() });
    },
  ];
  let i = 0;
  const tick = () => {
    if (!running.has(s.id)) return;
    s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
    steps[i++]();
    s.context.used = Math.min(s.context.total, s.context.used + 3200);
    if (i < steps.length) {
      s.transcript.push({ kind: 'thinking', at: Date.now() });
      touch(s);
      running.set(s.id, setTimeout(tick, 900));
    } else {
      running.delete(s.id);
      finishTurn(s, 'Want me to keep going?');
    }
  };
  running.set(s.id, setTimeout(tick, 700));
}

function stop(id) {
  const r = running.get(id);
  if (!r) return false;
  if (typeof r.kill === 'function') r.kill('SIGINT');
  else {
    clearTimeout(r);
    running.delete(id);
    const s = store.get(id);
    if (s) {
      s.transcript.push({ kind: 'note', text: 'Stopped by you' });
      finishTurn(s, '');
    }
  }
  return true;
}

function isRunning(id) {
  return running.has(id);
}

function stopAll() {
  for (const id of running.keys()) stop(id);
}

const api = { send, stop, stopAll, isRunning, onChange, handleEvent };
suggest.useRunner(api);
insights.useSuggestions(suggest);
module.exports = api;
