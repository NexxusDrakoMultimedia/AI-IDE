'use strict';
// Runs one Claude Code turn per message with `claude -p` in stream-json mode both ways,
// resuming the same Claude session each time, and folds the stream into transcript items.
// Permission prompts come back over the same pipe (`--permission-prompt-tool stdio`) and
// show up as approval cards; the answer is written back to the CLI's stdin.
// Falls back to a scripted demo turn when demo mode is on.

const { spawn } = require('child_process');
const fs = require('fs');
const store = require('./store');
const P = require('./parse');
const insights = require('./insights');
const suggest = require('./suggest');
const crypto = require('crypto');
const uploads = require('./uploads');

const config = require('./config');
const running = new Map(); // session id -> child process / demo timer
const pending = new Map(); // approval id -> { sessionId, input, suggestions, demo }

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
function addStep(s, name, input, toolUseId) {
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
  if (diff) s.transcript.push(toolUseId ? { ...diff, toolUseId } : diff);
}

function closeSteps(s) {
  for (const t of s.transcript) if (t.live) delete t.live;
}

// Approvals still open when a turn ends can no longer be answered.
function expireApprovals(s) {
  for (const t of s.transcript) {
    if (t.kind === 'approval' && t.state === 'pending') {
      t.state = 'expired';
      pending.delete(t.id);
    }
  }
  s.needsApproval = 0;
}

function finishTurn(s, finalText, error) {
  expireApprovals(s);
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

// images: [{ id, mime }] already saved by uploads.saveAll.
function send(id, text, { images } = {}) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  if (running.has(id)) throw new Error('A turn is already running in this session');
  if (s.worktree && s.worktree.removed) throw new Error('This chat’s worktree was removed. Start a new chat to keep working.');
  const userItem = { kind: 'user', id: crypto.randomUUID(), text, at: Date.now() };
  if (images && images.length) userItem.images = images;
  s.transcript.push(userItem);
  s.transcript.push({ kind: 'thinking', at: Date.now() });
  if (s.transcript.filter((t) => t.kind === 'user').length === 1 && s.title === 'New chat') s.title = P.short(text || 'Image', 70);
  touch(s, { status: 'working', questions: 0, choice: null, closedAt: null });

  suggest.checkTopic(s, userItem);
  if (config.get('demo') || s.demo) return demoTurn(s, text);
  return claudeTurn(s, text, userItem.images);
}

// The message as the CLI's stream-json input expects it: plain text, or image blocks then text.
function userMessage(text, images) {
  const imgs = uploads.blocks(images);
  const content = imgs.length ? [...imgs, ...(text ? [{ type: 'text', text }] : [])] : text;
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

function claudeTurn(s, text, images) {
  // The prompt goes on stdin, never argv, so text starting with '-' cannot be read as an option.
  const bin = config.get('claudeBin');
  // "Allow and remember" choices scoped to the chat are re-applied on every turn,
  // because each turn is a new CLI process.
  const remembered = s.sessionPerms || {};
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', remembered.mode || config.get('permissionMode')];
  if (s.claudeSessionId) args.push('--resume', s.claudeSessionId);
  if (config.get('chatModel')) args.push('--model', config.get('chatModel'));
  if (config.get('chatEffort')) args.push('--effort', config.get('chatEffort'));
  if (config.get('turnBudgetUsd') > 0) args.push('--max-budget-usd', String(config.get('turnBudgetUsd')));
  if (remembered.dirs && remembered.dirs.length) args.push('--add-dir', ...remembered.dirs);
  if (remembered.allow && remembered.allow.length) args.push('--allowedTools', ...remembered.allow);
  const cwd = s.cwd && fs.existsSync(s.cwd) ? s.cwd : process.cwd();

  let child;
  try {
    child = spawn(bin, args, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    // stdin stays open for approval answers; it is closed when the result arrives.
    child.stdin.write(userMessage(text, images));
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
      if (ev.type === 'control_request') {
        controlRequest(s, child, ev);
        continue;
      }
      if (ev.type === 'control_cancel_request') {
        cancelApproval(s, ev.request_id);
        continue;
      }
      handleEvent(s, ev, (t) => (finalText = t), (e) => (resultError = e));
      if (ev.type === 'result') child.stdin.end();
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
        addStep(s, block.name, block.input, block.id);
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

// The CLI asks before a tool runs. Show a card and hold the request until you answer.
function controlRequest(s, child, ev) {
  const req = ev.request || {};
  if (req.subtype !== 'can_use_tool') {
    // Nothing else is supported; answer so the CLI does not wait forever.
    const msg = { type: 'control_response', response: { subtype: 'error', request_id: ev.request_id, error: `The IDE does not handle ${req.subtype || 'this request'}` } };
    return child.stdin.writable && child.stdin.write(JSON.stringify(msg) + '\n');
  }
  if (req.tool_name === 'AskUserQuestion') {
    // The IDE has no form for this tool; Claude asks in plain text instead, which the
    // chat already handles (Waiting on you, numbered-choice card).
    const response = { behavior: 'deny', message: 'The IDE cannot show this question form. Ask the user the same question in plain text in your reply instead, with numbered options if there are choices.' };
    return child.stdin.writable && child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: ev.request_id, response } }) + '\n');
  }
  addApproval(s, ev.request_id, req.tool_name, req.input || {}, { description: req.description, suggestions: req.permission_suggestions, toolUseId: req.tool_use_id });
}

// The CLI withdrew a request (for example the turn was interrupted): the card can't be answered.
function cancelApproval(s, id) {
  const p = pending.get(id);
  if (!p || p.sessionId !== s.id) return;
  pending.delete(id);
  const card = s.transcript.find((t) => t.kind === 'approval' && t.id === id);
  if (card && card.state === 'pending') card.state = 'expired';
  s.needsApproval = Math.max(0, (s.needsApproval || 1) - 1);
  touch(s);
}

// Keep "remember" choices meant for this chat's session so later turns get them too.
function rememberForChat(s, suggestions) {
  const r = (s.sessionPerms ||= { mode: null, allow: [], dirs: [] });
  for (const x of suggestions) {
    if (x.destination !== 'session') continue; // the CLI saves the others in its settings files
    if (x.type === 'setMode' && x.mode) r.mode = x.mode;
    if (x.type === 'addRules' && x.behavior === 'allow' && Array.isArray(x.rules)) {
      for (const rule of x.rules) {
        const str = rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
        if (str && !r.allow.includes(str)) r.allow.push(str);
      }
    }
    if (x.type === 'addDirectories' && Array.isArray(x.directories)) for (const d of x.directories) if (!r.dirs.includes(d)) r.dirs.push(d);
  }
}

function addApproval(s, id, tool, input, { description, suggestions, demo, toolUseId } = {}) {
  // The card shows the change; the "Changed …" diff waits until you allow it.
  const at = toolUseId ? s.transcript.findIndex((t) => t.kind === 'diff' && t.toolUseId === toolUseId) : -1;
  const heldDiff = at >= 0 ? s.transcript.splice(at, 1)[0] : null;
  pending.set(id, { sessionId: s.id, input, suggestions: Array.isArray(suggestions) ? suggestions : [], demo: !!demo, heldDiff });
  s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
  closeSteps(s);
  s.transcript.push({
    kind: 'approval',
    id,
    tool,
    summary: P.requestText(tool, input),
    detail: P.approvalDetail(tool, input, s.cwd),
    description: description ? P.short(description, 200) : '',
    canAlways: Array.isArray(suggestions) && suggestions.length > 0,
    alwaysText: P.suggestionText(suggestions),
    state: 'pending',
    at: Date.now(),
  });
  s.needsApproval = (s.needsApproval || 0) + 1;
  touch(s);
}

// decision: allow | always | deny. Returns the session, or throws a message to show.
function answer(sessionId, approvalId, decision, message) {
  const s = store.get(sessionId);
  const p = pending.get(approvalId);
  const card = s && s.transcript.find((t) => t.kind === 'approval' && t.id === approvalId);
  if (!s || !card) throw new Error('No such approval');
  if (!p || card.state !== 'pending' || p.sessionId !== sessionId) throw new Error('This request was already answered or has expired');
  if (!['allow', 'always', 'deny'].includes(decision)) throw new Error('Unknown decision');
  const child = running.get(sessionId);
  if (!p.demo) {
    if (!child || typeof child.kill !== 'function' || !child.stdin.writable) throw new Error('The turn has ended');
    const response =
      decision === 'deny'
        ? { behavior: 'deny', message: message ? `The user denied this: ${String(message).slice(0, 500)}` : 'The user denied this in the IDE.' }
        : { behavior: 'allow', updatedInput: p.input, ...(decision === 'always' && p.suggestions.length ? { updatedPermissions: p.suggestions } : {}) };
    child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: approvalId, response } }) + '\n');
  }
  pending.delete(approvalId);
  if (decision === 'always') rememberForChat(s, p.suggestions);
  card.state = decision === 'deny' ? 'denied' : decision === 'always' ? 'always' : 'allowed';
  card.answeredAt = Date.now();
  if (decision !== 'deny' && p.heldDiff) s.transcript.push(p.heldDiff);
  s.needsApproval = Math.max(0, (s.needsApproval || 1) - 1);
  if (running.has(sessionId)) s.transcript.push({ kind: 'thinking', at: Date.now() });
  touch(s);
  if (p.demo && p.resume) p.resume(decision);
  return s;
}

// Scripted turn for demo sessions and DEMO=1: shows steps, a diff and a reply.
function demoTurn(s, text) {
  const steps = [
    () => s.transcript.push({ kind: 'hooks', count: 3, names: ['Prompt check', 'Model', 'Fleet'], at: Date.now() }),
    () => addStep(s, 'Grep', { pattern: P.short(text, 30) }),
    () => addStep(s, 'Read', { file_path: 'src/app.js' }),
    () => addStep(s, 'Bash', { description: 'Run the test suite' }),
    // In Manual mode the demo asks before writing, so the approval card can be tried.
    () => (config.get('permissionMode') === 'manual' ? 'ask' : addStep(s, 'Edit', { file_path: 'src/app.js', old_string: 'retry(3)', new_string: 'retry(5)' })),
    () => {
      closeSteps(s);
      s.transcript.push({ kind: 'assistant', text: `Demo mode: here is how I would handle “${P.short(text, 80)}”. Start the server without DEMO=1 to run the real Claude Code CLI.`, at: Date.now() });
    },
  ];
  let i = 0;
  const tick = () => {
    if (!running.has(s.id)) return;
    s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
    if (steps[i++]() === 'ask') {
      const id = crypto.randomUUID();
      const input = { file_path: 'src/app.js', old_string: 'retry(3)', new_string: 'retry(5)' };
      running.set(s.id, { waiting: id });
      addApproval(s, id, 'Edit', input, { description: 'app.js', suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }], demo: true });
      pending.get(id).resume = (decision) => {
        if (!running.has(s.id)) return;
        s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
        if (decision === 'deny') s.transcript.push({ kind: 'note', text: 'Skipped the edit you denied' });
        else addStep(s, 'Edit', input);
        s.transcript.push({ kind: 'thinking', at: Date.now() });
        touch(s);
        running.set(s.id, setTimeout(tick, 700));
      };
      return;
    }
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

const api = { send, stop, stopAll, isRunning, onChange, handleEvent, answer, userMessage };
suggest.useRunner(api);
insights.useSuggestions(suggest);
module.exports = api;
