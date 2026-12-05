'use strict';
// Runs one Claude Code turn per message with `claude -p` in stream-json mode both ways,
// resuming the same Claude session each time, and folds the stream into transcript items.
// Permission prompts come back over the same pipe (`--permission-prompt-tool stdio`) and
// show up as approval cards; the answer is written back to the CLI's stdin.
// Falls back to a scripted demo turn when demo mode is on.

const platform = require('./platform');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const P = require('./parse');
const insights = require('./insights');
const suggest = require('./suggest');
const crypto = require('crypto');
const uploads = require('./uploads');
const snapshot = require('./snapshot');
const spend = require('./spend');

const config = require('./config');
const watchdog = require('./watchdog');
const setup = require('./setup');
const secrets = require('./secrets');
const verify = require('./verify');
const protect = require('./protect');
const claudeconfig = require('./claudeconfig');
const resume = require('./resume');
// Notes that mark a turn the user stopped (a watchdog stop has its own card).
const STOP_NOTES = new Set(['Stopped by you', 'Stopped by Stop everything']);
const running = new Map(); // session id -> child process / demo timer
const pending = new Map(); // approval id -> { sessionId, input, suggestions, demo }

let emit = () => {};
function onChange(fn) {
  emit = fn;
}
// Subscription usage windows from the CLI's rate_limit_event (5-hour and 7-day).
// Called after every turn ends: (s, { error, stopped }). Checks and the batch queue listen.
const turnEndListeners = [];
function onTurnEnd(fn) {
  turnEndListeners.push(fn);
}
let emitUsage = () => {};
function onUsage(fn) {
  emitUsage = fn;
}
function usage() {
  return store.load().usage || null;
}
function recordUsage(info) {
  if (!info || typeof info !== 'object') return;
  const w = info.unifiedWindows || {};
  const pick = (x) => (x && typeof x.utilization === 'number' ? { used: x.utilization, resetsAt: x.resetsAt ? x.resetsAt * 1000 : null, status: x.status || null } : null);
  const u = { at: Date.now(), status: info.status || null, fiveHour: pick(w.five_hour), sevenDay: pick(w.seven_day), overage: info.isUsingOverage ? true : false };
  if (!u.fiveHour && !u.sevenDay && typeof info.utilization === 'number') u[info.rateLimitType === 'seven_day' ? 'sevenDay' : 'fiveHour'] = pick(info);
  store.load().usage = u;
  store.save();
  emitUsage(u);
}

// Streamed text arrives many times a second; send the session to browsers at most ~7 times a second.
const throttles = new Map();
function touchSoon(s) {
  if (throttles.has(s.id)) return;
  throttles.set(
    s.id,
    setTimeout(() => {
      throttles.delete(s.id);
      touch(s);
    }, 140)
  );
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
  if (diff) {
    const hits = secretsIn(name, input, diff.file);
    if (hits.length) diff.secrets = hits;
    s.transcript.push(toolUseId ? { ...diff, toolUseId } : diff);
  }
}
// Secrets in what an Edit, MultiEdit or Write call adds (all of it, not only the lines shown).
function secretsIn(name, input = {}, file) {
  const added = name === 'Write' ? input.content : name === 'Edit' ? input.new_string : name === 'MultiEdit' && Array.isArray(input.edits) ? input.edits.map((e) => e && e.new_string).join('\n') : '';
  if (!added) return [];
  return secrets.scanText(String(added).slice(0, 500_000), file).slice(0, 10).map(({ label, preview, fingerprint, line }) => ({ label, preview, fingerprint, line }));
}

function closeSteps(s) {
  for (const t of s.transcript) if (t.live && t.kind !== 'assistant') delete t.live;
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

function finishTurn(s, finalText, error, { blocked = false, repair = false } = {}) {
  expireApprovals(s);
  closeSteps(s);
  clearTimeout(throttles.get(s.id));
  throttles.delete(s.id);
  s.transcript = s.transcript.filter((t) => !(t.kind === 'assistant' && !String(t.text || '').trim()));
  s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
  for (const t of s.transcript) {
    if (t.kind === 'assistant') delete t.live; // a stop or crash mid-stream
    if (t.kind === 'agent' && t.status === 'running') t.status = error ? 'failed' : 'stopped';
  }
  if (s.turnStartedAt) {
    s.lastTurnMs = Date.now() - s.turnStartedAt;
    s.totalTurnMs = (s.totalTurnMs || 0) + s.lastTurnMs;
    s.turnStartedAt = null;
  }
  if (error && !repair) s.transcript.push({ kind: 'warning', title: 'The turn stopped with an error', sub: P.short(error, 300) });
  const questions = P.countQuestions(finalText);
  const choice = P.extractChoice(finalText);
  const turns = s.transcript.filter((t) => t.kind === 'user');
  const lastAsk = turns[turns.length - 1];
  const after = (t) => s.transcript.indexOf(t) > s.transcript.indexOf(lastAsk);
  const byWatchdog = s.transcript.some((t) => t.kind === 'watchdog' && !t.resolved && after(t));
  const stopped = blocked || repair || s.transcript.some((t) => t.kind === 'watchdog' && !t.resolved && !t.limitOnly && after(t)) || s.transcript.some((t) => t.kind === 'note' && t.at === undefined && STOP_NOTES.has(t.text) && after(t));
  if (lastAsk) lastAsk.done = !error && !stopped;
  s.endedAt = Date.now(); // for unread markers, alerts and the catch-up briefing
  touch(s, { status: questions || choice || byWatchdog ? 'waiting' : 'ready', questions: Math.max(questions, choice ? 1 : 0), choice });
  if (lastAsk) auditProtected(s, lastAsk).catch((e) => console.error(`[chat ${s.number}] protected-path audit: ${e.message}`));
  if (!error && !stopped) suggest.afterTurn(s);
  insights.afterTurn(s, { error: error || stopped });
  for (const fn of turnEndListeners) {
    try {
      Promise.resolve(fn(s, { error, stopped, blocked })).catch((e) => console.error(`[chat ${s.number}] after-turn: ${e.message}`));
    } catch (e) {
      console.error(`[chat ${s.number}] after-turn: ${e.message}`);
    }
  }
}

// After a turn: any change to a protected path since the snapshot taken before it, made by any
// means (Bash, a script, a tool that is not Edit), is flagged with a one-click restore.
async function auditProtected(s, ask) {
  if (!ask.snapshot || s.demo || config.get('demo')) return;
  const { files } = await snapshot.changes(ask.snapshot);
  const hits = protect.touched(s.cwd, files);
  if (!hits.length || !store.get(s.id)) return;
  const entries = hits.slice(0, 50).map((f) => ({ path: f.path, oldPath: f.oldPath || null, status: f.status }));
  const names = entries.map((f) => f.path);
  s.transcript.push({ kind: 'protected', id: crypto.randomUUID(), state: 'flagged', at: Date.now(), files: entries, more: hits.length - entries.length, from: ask.id, title: `${names.length === 1 ? 'A protected file was' : 'Protected files were'} changed this turn`, sub: P.short(names.join(', '), 300) });
  touch(s);
}

// Restore (or, with undo, put back again) the protected files a turn changed. A fresh snapshot
// is taken first, so the other direction always works and nothing else is touched.
async function restoreProtected(id, itemId, { undo = false } = {}) {
  const s = store.get(id);
  const item = s && s.transcript.find((t) => t.kind === 'protected' && t.id === itemId);
  if (!item) throw new Error('That warning is gone');
  if (running.has(id)) throw new Error('Claude is working in this chat. Wait for the turn to end.');
  const ask = s.transcript.find((t) => t.kind === 'user' && t.id === item.from);
  const base = undo ? item.snapshot : ask && ask.snapshot;
  if (undo ? item.state !== 'restored' : item.state === 'restored') throw new Error(undo ? 'Nothing to undo' : 'Already restored');
  if (!base) throw new Error('The snapshot from before that turn is gone, so the files cannot be restored.');
  if (!undo) {
    const fresh = await snapshot.take(s.cwd, `before restoring protected files in chat ${s.number}`);
    if (!fresh.commit) throw new Error(`Could not take a snapshot first (${fresh.skipped}), so nothing was restored.`);
    item.snapshot = fresh;
  }
  const r = await snapshot.restorePaths(base, undo ? snapshot.invertEntries(item.files) : item.files);
  item.state = undo ? 'flagged' : 'restored';
  s.transcript.push({ kind: 'note', text: undo ? 'Put the protected files back as Claude left them.' : `Restored ${item.files.length} protected file${item.files.length === 1 ? '' : 's'} from before the turn. Undo is on the warning.` });
  touch(s);
  return { ...r, state: item.state };
}

// images: [{ id, mime }] already saved by uploads.saveAll.
// unattended: a scheduled run (or a chat marked unattended) — the unattended profile applies.
// cliText: what the CLI is sent when it differs from what the chat shows as the user's message
// (a resume briefing wraps the user's own words).
function send(id, text, { images, unattended, auto, cliText } = {}) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  // A chat waiting for another starts from its banner (or when the other is done), with its worktree.
  if (s.waitFor) throw new Error(`This chat is waiting for chat ${String(s.waitFor.number).padStart(4, '0')}. Start it now, or cancel the wait first.`);
  if (running.has(id)) return steer(s, text, images);
  if (setup.hold(s, cliText || text, images, unattended, auto)) {
    s.transcript.push({ kind: 'note', text: `Your message is waiting for the worktree setup to finish: “${P.short(text || 'Image', 80)}”` });
    touch(s);
    return { queued: true };
  }
  if (s.worktree && s.worktree.removed) throw new Error('This chat’s worktree was removed. Start a new chat to keep working.');
  if (!(config.get('demo') || s.demo) && s.cwd && !fs.existsSync(s.cwd)) throw new Error(`This chat’s folder no longer exists: ${s.cwd}`);
  const over = !(config.get('demo') || s.demo) && spend.overBudget();
  if (over) throw new Error(`Today’s estimated spend ($${over.spent.toFixed(2)}) is over your daily budget ($${over.budget.toFixed(2)}). Raise it or turn off “Stop new turns over budget” in Settings → Account & usage.`);
  const chatOver = !(config.get('demo') || s.demo) && watchdog.chatBudget(s);
  if (chatOver) {
    budgetCard(s, budgetReason(chatOver), null);
    touch(s);
    const e = new Error(`This chat has spent $${chatOver.spent.toFixed(2)}, over its limit of $${chatOver.limit.toFixed(2)}. Choose Continue on the watchdog card to allow more, or raise “Spend limit per chat” in Settings.`);
    e.code = 'CHAT_BUDGET';
    throw e;
  }
  // resumeAt: the point in Claude's conversation just before this message, for rewinding.
  const userItem = { kind: 'user', id: crypto.randomUUID(), text, at: Date.now(), resumeAt: s.lastMessageUuid || null, sessionBefore: s.claudeSessionId || null };
  // A fork that has not had its first turn yet still shares the original's Claude session.
  if (s.forkPending) Object.assign(userItem, { forkPendingBefore: true, forkAtBefore: s.forkAt || null });
  if (images && images.length) userItem.images = images;
  if (unattended || s.unattended) userItem.unattended = true;
  if (auto) userItem.auto = String(auto); // batch, queued or playbook: not typed by you
  s.transcript.push(userItem);
  s.transcript.push({ kind: 'thinking', at: Date.now() });
  if (s.transcript.filter((t) => t.kind === 'user').length === 1 && s.title === 'New chat') s.title = P.short(text || 'Image', 70);
  touch(s, { status: 'working', questions: 0, choice: null, closedAt: null, turnStartedAt: Date.now() });

  suggest.checkTopic(s, userItem);
  if (config.get('demo') || s.demo) return demoTurn(s, text);
  return startTurn(s, cliText || text, userItem);
}

// Snapshot the folder first (for rewind and review), then run the turn. Until the CLI starts,
// a placeholder holds the session's place so Stop and new messages behave.
// Unattended turns (scheduled, or in an unattended chat or batch) need a snapshot unless Settings allow it.
const needsSnapshot = (userItem) => !!userItem.unattended && config.get('unattendedNoSnapshot') !== 'allow';
function blockTurn(s, userItem, reason) {
  userItem.blocked = true;
  userItem.snapshotSkipped = reason;
  const how = userItem.auto || (userItem.unattended ? 'scheduled' : 'unattended');
  s.transcript.push({ kind: 'warning', blocked: true, title: 'Turn blocked: no snapshot was taken', sub: `This ${how} turn did not run, because ${reason}. Nothing was changed. Send it yourself to run it, or allow it in Settings → Safety & watchdog.` });
  // Pull request auto-fix would send the same blocked turn again and again: hold it for you.
  if (userItem.auto === 'pr' && s.pr && s.pr.auto && !s.pr.auto.paused) s.pr.auto.paused = `A turn was blocked: ${reason}`;
  // A blocked turn did not happen: it counts as stopped, so queues pause and nothing runs after it.
  finishTurn(s, '', null, { blocked: true });
}

function startTurn(s, text, userItem) {
  if (!config.get('snapshots')) {
    if (needsSnapshot(userItem)) return blockTurn(s, userItem, 'snapshots are turned off');
    return claudeTurn(s, text, userItem.images, { unattended: !!userItem.unattended });
  }
  const holder = { starting: true, cancelled: false, stdin: { writable: false }, ide: null, kill() { this.cancelled = true; } };
  running.set(s.id, holder);
  const taking = snapshot.take(s.cwd, `before chat ${s.number}`).catch((e) => ({ skipped: e.message }));
  let timedOut = false;
  const timeout = new Promise((res) =>
    setTimeout(() => {
      timedOut = true;
      res({ skipped: 'taking the snapshot took too long' });
    }, 20000).unref()
  );
  // A snapshot that finishes after the timeout is not used, so give its ref back.
  taking.then((snap) => timedOut && snap && snap.commit && snapshot.release([snap]).catch(() => {}));
  Promise.race([taking, timeout])
    .then((snap) => {
      if (!store.get(s.id)) {
        // The chat was deleted while the snapshot was being taken.
        if (running.get(s.id) === holder) running.delete(s.id);
        if (snap && snap.commit && !timedOut) snapshot.release([snap]).catch(() => {});
        return;
      }
      if (snap && snap.commit) {
        userItem.snapshot = snap;
        if (!s.baseSnapshot) s.baseSnapshot = snap;
      } else if (snap) userItem.snapshotSkipped = snap.skipped;
      if (running.get(s.id) !== holder) return; // replaced or removed meanwhile
      running.delete(s.id);
      if (holder.cancelled) {
        s.transcript.push({ kind: 'note', text: holder.stopNote || 'Stopped by you' });
        return finishTurn(s, '');
      }
      if (!userItem.snapshot && needsSnapshot(userItem)) return blockTurn(s, userItem, snap && snap.skipped ? `no snapshot could be taken (${snap.skipped})` : 'no snapshot could be taken');
      claudeTurn(s, text, userItem.images, { unattended: !!userItem.unattended });
    });
}

// A message sent while Claude works goes straight into the running CLI. Claude reads it at
// the next step (between tool calls), or as the next turn if it is only writing text.
function steer(s, text, images) {
  const child = running.get(s.id);
  const proc = child && child.ide;
  if (!proc || !child.stdin.writable || proc.closing) {
    const e = new Error('A turn is already running in this session');
    e.code = 'BUSY';
    throw e;
  }
  const item = { kind: 'user', id: crypto.randomUUID(), text, at: Date.now(), steer: true };
  if (images && images.length) item.images = images;
  s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
  s.transcript.push(item, { kind: 'thinking', at: Date.now() });
  clearTimeout(proc.closeTimer);
  proc.sent++;
  proc.items.push(item);
  child.stdin.write(userMessage(text, images));
  touch(s);
  return item;
}

// The message as the CLI's stream-json input expects it: plain text, or image blocks then text.
function userMessage(text, images) {
  const imgs = uploads.blocks(images);
  const content = imgs.length ? [...imgs, ...(text ? [{ type: 'text', text }] : [])] : text;
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

const CLOSE_GRACE_MS = 400;

// Per-chat instructions, output style and subagents, and the protected paths as permission
// rules, in one --settings object.
function extraArgs(s, cwd, unattended) {
  const prefs = s.prefs || {};
  const args = [];
  if (prefs.instructions) args.push('--append-system-prompt', String(prefs.instructions));
  if (Array.isArray(prefs.agents) && prefs.agents.length) {
    const agents = Object.fromEntries(prefs.agents.map((a) => [a.name, { description: a.description, prompt: a.prompt, ...(a.tools && a.tools.length ? { tools: a.tools } : {}) }]));
    args.push('--agents', JSON.stringify(agents));
  }
  const settings = {};
  if (prefs.outputStyle) settings.outputStyle = prefs.outputStyle;
  let rules = null;
  try {
    rules = protect.rulesFor(cwd, { unattended });
  } catch {}
  if (rules) settings.permissions = rules;
  if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings));
  return args;
}

// The unattended profile: a fixed mode, no remembered grants, rules it may never use.
function permissionArgs(s, unattended) {
  if (unattended) {
    const deny = String(config.get('unattendedDeny') || '').split(',').map((x) => x.trim()).filter(Boolean);
    return ['--permission-mode', config.get('unattendedMode') || 'acceptEdits', ...(deny.length ? ['--disallowedTools', ...deny] : [])];
  }
  const remembered = s.sessionPerms || {};
  const prefs = s.prefs || {};
  const args = ['--permission-mode', prefs.mode || remembered.mode || config.get('permissionMode')];
  if (remembered.dirs && remembered.dirs.length) args.push('--add-dir', ...remembered.dirs);
  if (remembered.allow && remembered.allow.length) args.push('--allowedTools', ...remembered.allow);
  return args;
}

function claudeTurn(s, text, images, { unattended = false } = {}) {
  // The prompt goes on stdin, never argv, so text starting with '-' cannot be read as an option.
  const bin = config.get('claudeBin');
  // "Allow and remember" choices scoped to the chat are re-applied on every turn,
  // because each turn is a new CLI process.
  const prefs = s.prefs || {}; // chosen in the message box for this chat
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages', '--permission-prompt-tool', 'stdio', ...permissionArgs(s, unattended)];
  const resumed = !!s.claudeSessionId;
  if (s.claudeSessionId) args.push('--resume', s.claudeSessionId);
  if (s.claudeSessionId && s.forkPending) args.push(...(s.forkAt ? ['--resume-session-at', s.forkAt] : []), '--fork-session');
  if (prefs.model || config.get('chatModel')) args.push('--model', prefs.model || config.get('chatModel'));
  if (prefs.effort || config.get('chatEffort')) args.push('--effort', prefs.effort || config.get('chatEffort'));
  if (config.get('turnBudgetUsd') > 0) args.push('--max-budget-usd', String(config.get('turnBudgetUsd')));
  const cwd = s.cwd || process.cwd();
  args.push(...extraArgs(s, cwd, unattended));
  // Only the allowed MCP servers, from a private temporary file removed when the turn ends.
  const allowed = claudeconfig.resolveAllow(Array.isArray(prefs.mcp) ? prefs.mcp : null, unattended ? claudeconfig.parseAllow(config.get('unattendedMcp')) : null);
  let mcpDir = null;
  if (allowed) {
    try {
      const m = claudeconfig.writeMcpConfig(cwd, allowed);
      mcpDir = m.dir;
      args.push('--mcp-config', m.file, '--strict-mcp-config');
    } catch (e) {
      return finishTurn(s, '', `Could not set up the allowed MCP servers: ${e.code || 'error'}. The turn did not start.`);
    }
  }

  let child;
  try {
    child = platform.spawnBin(bin, args, { cwd, env: platform.childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    // stdin stays open for approval answers; it is closed when the result arrives.
    child.stdin.write(userMessage(text, images));
  } catch (e) {
    claudeconfig.dropMcpConfig(mcpDir);
    return finishTurn(s, '', `Could not start ${bin}: ${e.message}`);
  }
  running.set(s.id, child);
  // sent/echoed: messages written to stdin and messages the CLI has taken in. The process is
  // done when a result arrives and every message sent has been taken in.
  const firstItem = [...s.transcript].reverse().find((t) => t.kind === 'user');
  child.ide = { sent: 1, echoed: 0, costSoFar: 0, live: [], closing: false, items: firstItem ? [firstItem] : [], wd: watchdog.create({ unattended }), waitingMs: 0, rec: verify.recorder(), mcpAllowed: allowed };
  child.once('close', () => claudeconfig.dropMcpConfig(mcpDir));
  child.once('error', () => claudeconfig.dropMcpConfig(mcpDir));
  // The watchdog's clock: time spent waiting for your approval does not count (when attended).
  let lastTick = Date.now();
  child.ide.wdTimer = setInterval(() => {
    const now = Date.now();
    if (s.needsApproval) child.ide.waitingMs += now - lastTick;
    lastTick = now;
    const why = child.ide.wd.time(now, { waitingMs: child.ide.waitingMs });
    if (why) stop(s.id, { reason: why });
  }, 5000);
  child.ide.wdTimer.unref();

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
      const proc = child.ide;
      // A new turn starting after a result means the CLI went on with a queued message.
      const turnOutput = (ev.type === 'user' && ev.isReplay) || (ev.type === 'system' && ev.subtype === 'init') || ev.type === 'assistant' || ev.type === 'stream_event';
      if (turnOutput && proc.closeTimer && !proc.closing) {
        clearTimeout(proc.closeTimer);
        proc.closeTimer = null;
      }
      if (ev.type === 'user' && ev.isReplay) {
        proc.echoed++;
        proc.replays = true;
        if (proc.afterResult) {
          // A queued message starts a new turn in the same process: fresh watchdog limits.
          proc.afterResult = false;
          proc.wd = watchdog.create({ unattended: proc.wd.unattended });
          proc.waitingMs = 0;
          proc.rec = verify.recorder();
        }
        continue;
      }
      if (ev.type === 'stream_event') {
        if (!ev.parent_tool_use_id) streamDelta(s, proc, ev.event || {}); // subagents' text goes in their cards
        continue;
      }
      if (ev.type === 'rate_limit_event') {
        recordUsage(ev.rate_limit_info);
        continue;
      }
      if (ev.type === 'result') {
        // total_cost_usd is the running total for this process; count only what is new.
        if (typeof ev.total_cost_usd === 'number') {
          const total = ev.total_cost_usd;
          ev = { ...ev, total_cost_usd: Math.max(0, total - proc.costSoFar) };
          proc.costSoFar = Math.max(proc.costSoFar, total);
        }
        // Only the last turn's outcome counts: an error in an earlier inner turn is already shown.
        resultError = null;
        finalText = '';
      }
      try {
        handleEvent(s, ev, (t) => (finalText = t), (e) => (resultError = e), proc);
      } catch (e) {
        console.error(`[chat ${s.number}] could not handle a ${ev.type} event: ${e.stack || e.message}`);
      }
      if (ev.type === 'result' && !ev.is_error) attachClaims(s, finalText, proc);
      if (ev.type === 'result') {
        // The CLI echoes a queued message when it starts on it, just after this result, so
        // echoed < sent means another turn follows in this process. Otherwise close stdin after
        // a short grace period, which any further output (a new turn starting) cancels.
        // A CLI too old to replay user messages never echoes: then every result is the last.
        endOfInnerTurn(s, ev, proc);
        proc.afterResult = true;
        if (!proc.replays || proc.echoed >= proc.sent) {
          clearTimeout(proc.closeTimer);
          proc.closeTimer = setTimeout(() => {
            if (!proc.replays || proc.echoed >= proc.sent) {
              proc.closing = true;
              child.stdin.end();
            }
          }, CLOSE_GRACE_MS);
        }
      }
    }
  });
  child.stderr.on('data', (c) => (stderr += c).length > 8000 && (stderr = stderr.slice(-8000)));
  child.on('error', (e) => {
    clearInterval(child.ide && child.ide.wdTimer);
    running.delete(s.id);
    finishTurn(s, '', e.code === 'ENOENT' ? `${bin} was not found. Set Claude Code command in Settings, or turn on demo mode.` : e.message);
  });
  child.on('close', (code, signal) => {
    clearTimeout(child.ide && child.ide.closeTimer);
    clearInterval(child.ide && child.ide.wdTimer);
    if (!running.has(s.id)) return;
    running.delete(s.id);
    const stopped = !!signal || !!child.stopRequested; // on Windows a stop ends with an exit code
    const err = stopped ? 'Stopped' : resultError || (code ? stderr.trim() || `claude exited with code ${code}` : null);
    if (stopped && child.stopReason) watchdogStopped(s, child.stopReason, child.ide);
    else if (stopped) s.transcript.push({ kind: 'note', text: child.stopNote || 'Stopped by you' });
    const items = child.ide ? child.ide.items : [];
    items.slice(0, -1).forEach((t) => t.done === undefined && (t.done = !err && !stopped));
    // --resume could not find the session: offer a way forward instead of the raw error.
    const repair = !stopped && !!resumed && resume.isMissing(err) && addRepairCard(s);
    finishTurn(s, finalText, stopped ? null : err, { repair });
  });
}

// The recovery card for a chat whose Claude session file is gone. It keeps the message that
// failed, so either action can send it again. False when there is no message to keep.
function addRepairCard(s) {
  const ask = [...s.transcript].reverse().find((t) => t.kind === 'user');
  if (!ask) return false;
  s.transcript = s.transcript.filter((t) => !(t.kind === 'resume-repair' && !t.resolved));
  s.transcript.push({ kind: 'resume-repair', id: crypto.randomUUID(), askId: ask.id, at: Date.now(), sessionId: s.claudeSessionId, text: ask.text || '', images: ask.images || undefined });
  return true;
}

// Carry on after the repair card: 'briefing' starts a fresh session with a redacted summary of
// the chat so far, 'retry' sends the message again unchanged. Nothing in the transcript or the
// folder is touched either way.
function resumeRepair(id, cardId, mode) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  if (running.has(id)) throw new Error('This chat is busy');
  const card = s.transcript.find((t) => t.kind === 'resume-repair' && t.id === cardId);
  if (!card) throw new Error('That card is gone');
  if (card.resolved) throw new Error('That has already been done');
  if (mode !== 'briefing' && mode !== 'retry') throw new Error('Unknown repair action');
  const text = card.text;
  // The message that failed: the new turn keeps its unattended and auto flags.
  const ask = s.transcript.find((t) => t.kind === 'user' && t.id === card.askId) || {};
  const flags = { images: card.images, unattended: !!ask.unattended || undefined, auto: ask.auto || undefined };
  if (mode === 'briefing') {
    const message = resume.briefing(s, card.askId, text);
    s.lostSessionId = card.sessionId || s.claudeSessionId || null;
    s.claudeSessionId = null; // the next turn starts a fresh session
    s.forkPending = false;
    s.forkAt = undefined;
    s.lastMessageUuid = null;
    card.resolved = 'briefing';
    s.transcript.push({ kind: 'note', text: 'Continuing in a new Claude session with a summary of this chat so far (secrets removed).' });
    // The chat shows what you wrote; only the CLI gets the briefing around it.
    return send(id, text, { ...flags, cliText: message });
  }
  card.resolved = 'retry';
  return send(id, text, flags);
}

// Receipts for "tests pass" and the like in the turn's last reply (see verify.js).
function attachClaims(s, text, proc) {
  if (!proc || !proc.rec || !text) return;
  let claims = [];
  try {
    claims = verify.judge(text, proc.rec.events, { checksCommand: protect.checksCommandFor(s.cwd) });
  } catch {}
  if (!claims.length) return;
  const lastAsk = [...s.transcript].reverse().find((t) => t.kind === 'user');
  const reply = [...s.transcript].reverse().find((t) => t.kind === 'assistant' && (!lastAsk || s.transcript.indexOf(t) > s.transcript.indexOf(lastAsk)));
  if (reply) reply.claims = claims;
}

// A turn ended but another message is still queued in the CLI: mark the answered ones done.
function endOfInnerTurn(s, ev, proc) {
  closeSteps(s);
  // The result answers every message the CLI has taken in so far.
  proc.items.slice(0, proc.replays ? proc.echoed : proc.sent).forEach((t) => (t.done = !ev.is_error));
  for (const t of proc.live) {
    // Streamed text the final message never confirmed.
    delete t.live;
    if (!String(t.text || '').trim()) s.transcript.splice(s.transcript.indexOf(t), 1);
  }
  proc.live = [];
  s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
  s.transcript.push({ kind: 'thinking', at: Date.now() });
  touch(s);
}

// Live text: --include-partial-messages sends content_block deltas before the full message.
function streamDelta(s, proc, e) {
  if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'text') {
    closeSteps(s);
    s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
    const item = { kind: 'assistant', text: e.content_block.text || '', at: Date.now(), live: true };
    s.transcript.push(item);
    proc.live.push(item);
    return touchSoon(s);
  }
  if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
    const item = proc.live[proc.live.length - 1];
    if (item) {
      item.text += e.delta.text || '';
      touchSoon(s);
    }
  }
}

// When this turn limits MCP servers, a limited server that failed to start is raised in the chat
// instead of the turn carrying on as if it were there. Said once per set of failures.
function mcpHealthGate(s, proc) {
  const allowed = proc && proc.mcpAllowed;
  const failed = Array.isArray(allowed) ? s.capabilities.mcp.filter((m) => m.status === 'failed' && allowed.includes(m.name)).map((m) => m.name) : [];
  const key = failed.slice().sort().join(',');
  if ((s.mcpFailed || '') === key) return;
  s.mcpFailed = key;
  if (!failed.length) return;
  s.transcript.push({ kind: 'warning', mcp: true, title: `${failed.length === 1 ? 'An allowed MCP server' : 'Allowed MCP servers'} failed to start: ${failed.join(', ')}`, sub: 'This turn is running without it. Check the server with “claude mcp list”, or choose a different set in the chat’s MCP servers.', at: Date.now() });
}

// Capabilities the CLI reports at start: tools, MCP servers, slash commands, skills, agents.
function capabilitiesOf(ev) {
  const names = (xs) => (Array.isArray(xs) ? xs.map((x) => (typeof x === 'string' ? x : x && (x.name || x.id))).filter(Boolean).slice(0, 300) : []);
  return {
    at: Date.now(),
    version: ev.claude_code_version || null,
    permissionMode: ev.permissionMode || null,
    tools: names(ev.tools),
    mcp: Array.isArray(ev.mcp_servers) ? ev.mcp_servers.slice(0, 100).map((m) => ({ name: String(m.name || ''), status: String(m.status || '') })) : [],
    commands: names(ev.slash_commands),
    skills: names(ev.skills),
    agents: names(ev.agents),
    plugins: names(ev.plugins),
  };
}

// ---- Subagents: each Agent/Task call gets a card with its own steps and result.
const AGENT_TOOLS = new Set(['Agent', 'Task']);
function startAgent(s, block) {
  closeSteps(s);
  const input = block.input || {};
  s.transcript.push({ kind: 'agent', id: block.id, description: P.short(input.description || 'Subagent', 120), type: input.subagent_type || 'general-purpose', prompt: P.short(input.prompt || '', 2000), steps: [], text: '', status: 'running', at: Date.now(), ...(input.run_in_background ? { background: true } : {}) });
}
const agentOf = (s, id) => id && s.transcript.find((t) => t.kind === 'agent' && t.id === id);
function subagentMessage(s, ev) {
  const a = agentOf(s, ev.parent_tool_use_id);
  if (!a) return;
  for (const block of ev.message.content || []) {
    if (block.type === 'text' && block.text.trim()) a.text = P.short(block.text, 4000);
    else if (block.type === 'tool_use') {
      watchTool(s, block.name, block.input, ev.parent_tool_use_id);
      if (a.steps.length < 300) a.steps.push(P.describeTool(block.name, block.input));
      a.toolUses = (a.toolUses || 0) + 1;
      const diff = P.diffFromTool(block.name, block.input, s.cwd);
      if (diff && (a.diffs || (a.diffs = [])).length < 20) a.diffs.push(diff);
    }
  }
  touchSoon(s);
}
function agentEvent(s, ev) {
  const a = agentOf(s, ev.tool_use_id);
  if (!a) return;
  if (ev.subtype === 'task_progress' && ev.description) a.activity = P.short(ev.description, 140);
  if (ev.usage) a.tokens = ev.usage.total_tokens || a.tokens;
  if (ev.subtype === 'task_notification') {
    a.status = ev.status === 'completed' ? 'done' : ev.status === 'failed' || ev.status === 'error' ? 'failed' : ev.status || 'done';
    if (ev.summary) a.summary = P.short(ev.summary, 4000);
    if (ev.usage && ev.usage.duration_ms) a.ms = ev.usage.duration_ms;
    delete a.activity;
  }
  touchSoon(s);
}
// Results of tools: subagents finishing, task ids for the to-do list, dev-server ports.
function toolResults(s, ev) {
  if (ev.parent_tool_use_id) return; // inside a subagent
  for (const block of Array.isArray(ev.message.content) ? ev.message.content : []) {
    if (block.type !== 'tool_result') continue;
    const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') : '';
    const a = agentOf(s, block.tool_use_id);
    // A background agent's result only says it was launched; its task_notification ends it.
    if (a && a.status === 'running' && (block.is_error || !(a.background || /\blaunched\b|running in the background/i.test(text)))) a.status = block.is_error ? 'failed' : 'done';
    const pendingTodo = (s.todos || []).find((t) => t.toolUseId === block.tool_use_id);
    if (pendingTodo) {
      const m = /#(\d+)/.exec(text);
      if (block.is_error) s.todos = s.todos.filter((t) => t !== pendingTodo); // refused or failed: no task
      else {
        pendingTodo.id = m ? m[1] : `local-${block.tool_use_id}`;
        delete pendingTodo.toolUseId;
      }
    }
    const tool = toolNames.get(block.tool_use_id);
    toolNames.delete(block.tool_use_id);
    const proc = running.get(s.id) && running.get(s.id).ide;
    if (proc && proc.rec) proc.rec.result(block.tool_use_id, { error: block.is_error, text });
    if (tool === 'Bash' || tool === 'BashOutput') notePorts(s, text);
  }
  touchSoon(s);
}
// Tool name by tool_use id, until its result arrives (results do not repeat the name).
const toolNames = new Map();
function trackTodos(s, block) {
  const next = P.applyTodoTool(s.todos || [], block.name, block.input || {});
  if (!next) return;
  if (block.name === 'TaskCreate') next[next.length - 1].toolUseId = block.id; // id comes in the result
  s.todos = next;
  s.todosAt = Date.now();
}
// Databases and caches, not pages to preview.
const SERVICE_PORTS = new Set([3306, 5432, 6379, 9200, 11211, 27017, 5672, 9092]);
function notePorts(s, text) {
  const found = P.findPorts(text).filter((p) => p !== Number(config.get('port') || process.env.PORT || 4317) && !SERVICE_PORTS.has(p));
  if (!found.length) return;
  s.previewPorts = [...new Set([...found, ...(s.previewPorts || [])])].slice(0, 5);
}

function handleEvent(s, ev, setFinal, setError, proc) {
  if (ev.type === 'system' && ev.subtype === 'init') {
    if (s.forkPending && ev.session_id && ev.session_id !== s.claudeSessionId) {
      s.forkPending = false; // the CLI gave the fork its own session id
      delete s.forkAt;
      s.forkedSession = ev.session_id;
    }
    s.claudeSessionId = ev.session_id || s.claudeSessionId;
    s.model = ev.model || s.model;
    s.capabilities = capabilitiesOf(ev);
    mcpHealthGate(s, proc);
    if (Array.isArray(ev.hooks) && ev.hooks.length) s.transcript.push({ kind: 'hooks', count: ev.hooks.length, names: ev.hooks.slice(0, 5), at: Date.now() });
    return touch(s);
  }
  if (ev.type === 'system' && ev.subtype === 'status' && ev.permissionMode) {
    s.liveMode = ev.permissionMode; // e.g. leaving plan mode once a plan is approved
    return touch(s);
  }
  if (ev.type === 'system' && /^task_/.test(ev.subtype || '')) return agentEvent(s, ev);
  if (ev.type === 'system' && /hook/.test(ev.subtype || '')) {
    const last = s.transcript[s.transcript.length - 1];
    const name = ev.hook_name || ev.hook_event_name || 'hook';
    if (last && last.kind === 'hooks' && last.live) {
      last.count++;
      if (!last.names.includes(name) && last.names.length < 5) last.names.push(name);
    } else s.transcript.push({ kind: 'hooks', count: 1, names: [name], at: Date.now(), live: true });
    return touch(s);
  }
  if (ev.type === 'assistant' && ev.message && ev.parent_tool_use_id) return subagentMessage(s, ev);
  if (ev.type === 'user' && ev.message && !ev.isReplay) return toolResults(s, ev);
  if (ev.type === 'assistant' && ev.message) {
    if (ev.uuid) s.lastMessageUuid = ev.uuid; // where a fork made now branches off
    const ctx = P.contextFromUsage(ev.message.usage);
    if (ctx && ctx.used) s.context = { ...s.context, ...ctx };
    for (const block of ev.message.content || []) {
      // Each text block was streamed first: match it to its streamed copy, blank or not.
      const live = block.type === 'text' && proc ? proc.live.shift() : null;
      if (block.type === 'text' && !block.text.trim()) {
        if (live) s.transcript.splice(s.transcript.indexOf(live), 1);
      } else if (block.type === 'text') {
        closeSteps(s);
        s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
        // Replace the streamed copy of this block with the final text, or add it.
        if (live) {
          live.text = block.text;
          delete live.live;
        } else s.transcript.push({ kind: 'assistant', text: block.text, at: Date.now() });
        s.transcript.push({ kind: 'thinking', at: Date.now() });
        notePorts(s, block.text);
        setFinal(block.text);
      } else if (block.type === 'tool_use') {
        s.transcript = s.transcript.filter((t) => t.kind !== 'thinking');
        watchTool(s, block.name, block.input);
        if (proc && proc.rec) proc.rec.tool(block.name, block.input, block.id);
        if (AGENT_TOOLS.has(block.name) && block.input && block.input.prompt) startAgent(s, block);
        else addStep(s, block.name, block.input, block.id);
        trackTodos(s, block);
        if (block.id) {
          toolNames.set(block.id, block.name);
          if (toolNames.size > 5000) toolNames.delete(toolNames.keys().next().value);
        }
        s.transcript.push({ kind: 'thinking', at: Date.now() });
      }
    }
    return touch(s);
  }
  if (ev.type === 'result') {
    if (ev.session_id) s.claudeSessionId = ev.session_id;
    if (ev.is_error) setError(ev.result || ev.subtype || 'Claude reported an error');
    else if (ev.result) setFinal(ev.result);
    if (typeof ev.total_cost_usd === 'number') {
      s.cost = (s.cost || 0) + ev.total_cost_usd;
      recordTurnSpend(s, ev);
      const over = watchdog.chatBudget(s);
      if (over) {
        const reason = budgetReason(over);
        // Stop a process that would go on with a queued message; one that is ending just gets
        // the card, so Continue can lift the limit.
        if (running.has(s.id) && proc && proc.replays && proc.echoed < proc.sent) stop(s.id, { reason });
        else budgetCard(s, reason, proc);
      }
    }
  }
}

const budgetReason = (over) => `this chat spent $${over.spent.toFixed(2)}, over its limit of $${over.limit.toFixed(2)}`;
// One spend entry per model the turn used (the result's modelUsage), splitting the turn's
// total by each model's own cost; otherwise one entry with the turn's usage and chat's model.
function recordTurnSpend(s, ev) {
  const effort = (s.prefs && s.prefs.effort) || config.get('chatEffort') || '';
  const mu = ev.modelUsage && typeof ev.modelUsage === 'object' ? Object.entries(ev.modelUsage) : [];
  const sum = mu.reduce((n, [, u]) => n + (Number(u && u.costUSD) || 0), 0);
  if (mu.length && sum > 0) {
    for (const [model, u] of mu) {
      const share = (Number(u.costUSD) || 0) / sum;
      if (share > 0) spend.record({ session: s, kind: 'chat', usd: ev.total_cost_usd * share, model, effort, tokens: { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadInputTokens, cacheWrite: u.cacheCreationInputTokens } });
    }
    return;
  }
  const u = ev.usage || {};
  const model = (s.prefs && s.prefs.model) || config.get('chatModel') || s.model;
  spend.record({ session: s, kind: 'chat', usd: ev.total_cost_usd, model, effort, tokens: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens } });
}

// A spend-limit card, unless one is already open.
function budgetCard(s, reason, proc) {
  if (s.transcript.some((t) => t.kind === 'watchdog' && t.budget && !t.resolved)) return;
  watchdogStopped(s, reason, proc, { limitOnly: true });
}

// Count a tool call against the running turn's watchdog, and stop the turn if it says so.
function watchTool(s, name, input, scope = '') {
  const child = running.get(s.id);
  const wd = child && child.ide && child.ide.wd;
  if (!wd || child.stopReason) return;
  const why = wd.tool(name, input, scope || '');
  if (why) stop(s.id, { reason: why });
}
// The note and the card after the watchdog stopped a turn.
// limitOnly: the turn was not stopped (it had ended); the card only offers to lift the limit.
function watchdogStopped(s, reason, proc, { limitOnly = false } = {}) {
  s.transcript.push({ kind: 'note', text: limitOnly ? `Spend limit reached: ${reason}` : `Stopped by watchdog: ${reason}` });
  const lastAsk = [...s.transcript].reverse().find((t) => t.kind === 'user' && !t.steer);
  s.transcript.push({ kind: 'watchdog', id: crypto.randomUUID(), reason, at: Date.now(), tools: proc && proc.wd ? proc.wd.count() : 0, unattended: !!(proc && proc.wd && proc.wd.unattended), budget: /over its limit/.test(reason), ...(limitOnly ? { limitOnly: true } : {}), rewindTo: lastAsk && lastAsk.snapshot ? lastAsk.id : null });
}
// Continue after a watchdog stop: resolve the card, and for a spend stop count spending afresh.
function watchdogContinue(id, cardId) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  const card = s.transcript.find((t) => t.kind === 'watchdog' && (!cardId || t.id === cardId) && !t.resolved);
  if (card) card.resolved = true;
  if (watchdog.chatBudget(s) || (card && card.budget)) s.costLimitFrom = s.cost || 0;
  touch(s);
  return s;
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
    if (x.type === 'setMode' && x.mode) {
      r.mode = x.mode;
      if (s.prefs && s.prefs.mode) s.prefs.mode = x.mode; // a mode picked in the message box follows too
    }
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
  // Approving a plan can also switch to accepting edits, as Claude Code offers.
  if (tool === 'ExitPlanMode' && !(Array.isArray(suggestions) && suggestions.length)) suggestions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
  pending.set(id, { sessionId: s.id, tool, input, suggestions: Array.isArray(suggestions) ? suggestions : [], demo: !!demo, heldDiff });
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
    ruleHint: require('./rules').hintFor(tool, input, suggestions),
    state: 'pending',
    at: Date.now(),
  });
  s.needsApproval = (s.needsApproval || 0) + 1;
  armApprovalTimeout(s, id, demo);
  touch(s);
}

// Deny an approval nobody answers in time (unattended turns, or every chat when set), with a
// reason Claude can act on, so the turn goes on instead of waiting for the watchdog.
function armApprovalTimeout(s, id, demo) {
  const min = config.get('approvalTimeoutMin');
  const child = running.get(s.id);
  const unattended = !!(child && child.ide && child.ide.wd && child.ide.wd.unattended);
  if (demo || !(min > 0) || !(unattended || config.get('approvalTimeoutAll'))) return;
  const t = setTimeout(() => {
    const p = pending.get(id);
    const card = s.transcript.find((x) => x.kind === 'approval' && x.id === id);
    if (!p || !card || card.state !== 'pending' || !store.get(s.id)) return;
    try {
      answer(s.id, id, 'deny', `Nobody answered this request within ${min} minute${min === 1 ? '' : 's'}${unattended ? ' (this chat runs unattended)' : ''}, so it was denied. Do not ask for it again in this turn. Go on without it if you can; otherwise stop and say exactly what you need and why.`, { raw: true });
      card.timedOut = true;
      s.transcript.push({ kind: 'note', text: `Denied “${P.short(card.summary || card.tool, 80)}” after ${min} minute${min === 1 ? '' : 's'} without an answer.` });
      touch(s);
    } catch {}
  }, min * 60e3);
  t.unref();
}

// decision: allow | always | deny. Returns the session, or throws a message to show.
// raw: message is the whole reason (a timeout), not something the user typed.
function answer(sessionId, approvalId, decision, message, { raw = false } = {}) {
  const s = store.get(sessionId);
  const p = pending.get(approvalId);
  const card = s && s.transcript.find((t) => t.kind === 'approval' && t.id === approvalId);
  if (!s || !card) throw new Error('No such approval');
  if (!p || card.state !== 'pending' || p.sessionId !== sessionId) throw new Error('This request was already answered or has expired');
  if (!['allow', 'always', 'deny'].includes(decision)) throw new Error('Unknown decision');
  const child = running.get(sessionId);
  // Never let one click switch the CLI into bypassing every permission check.
  p.suggestions = (p.suggestions || []).filter((x) => !(x && x.type === 'setMode' && x.mode === 'bypassPermissions'));
  if (!p.demo) {
    if (!child || typeof child.kill !== 'function' || !child.stdin.writable) throw new Error('The turn has ended');
    const response =
      decision === 'deny'
        ? { behavior: 'deny', message: raw ? String(message) : message ? `The user denied this: ${String(message).slice(0, 500)}` : 'The user denied this in the IDE.' }
        : { behavior: 'allow', updatedInput: p.input, ...(decision === 'always' && p.suggestions.length ? { updatedPermissions: p.suggestions } : {}) };
    child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: approvalId, response } }) + '\n');
  }
  pending.delete(approvalId);
  if (decision === 'always') rememberForChat(s, p.suggestions);
  if (p.tool === 'ExitPlanMode' && decision !== 'deny') {
    // The plan is approved: leave plan mode for this chat's next turns too.
    // "Always" takes the mode the CLI itself suggested (usually acceptEdits).
    const sm = decision === 'always' && (p.suggestions || []).find((x) => x && x.type === 'setMode' && ['default', 'acceptEdits'].includes(x.mode));
    s.prefs = { ...(s.prefs || {}), mode: sm ? sm.mode : decision === 'always' ? 'acceptEdits' : 'default' };
  }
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

// reason: why the watchdog stopped it (none for your own Stop). note: a different stop note.
function stop(id, { sync = false, reason, note } = {}) {
  const r = running.get(id);
  if (!r) return false;
  if (typeof r.kill === 'function') {
    if (reason && !r.stopRequested) r.stopReason = reason;
    if (note && !r.stopRequested) r.stopNote = note;
    if (r.starting) {
      r.kill(); // still taking the snapshot: the placeholder ends it
      return true;
    }
    // Windows has no SIGINT for other processes: end the CLI and what it started. Its exit then
    // carries a code, not a signal, so remember that this was a stop and not a failure.
    r.stopRequested = true;
    platform.WIN && r.pid ? platform.killTree(r, 'SIGTERM', { sync }) : r.kill('SIGINT');
  }
  else {
    clearTimeout(r);
    running.delete(id);
    const s = store.get(id);
    if (s) {
      s.transcript.push({ kind: 'note', text: note || 'Stopped by you' });
      finishTurn(s, '');
    }
  }
  return true;
}

// Expire every approval still open, in every chat (Stop everything).
function expirePending() {
  let n = 0;
  for (const s of store.sessions()) {
    if (!s.needsApproval && !s.transcript.some((t) => t.kind === 'approval' && t.state === 'pending')) continue;
    n += s.transcript.filter((t) => t.kind === 'approval' && t.state === 'pending').length;
    expireApprovals(s);
    touch(s);
  }
  return n;
}

function isRunning(id) {
  return running.has(id);
}

function stopAll({ note } = {}) {
  const ids = [...running.keys()];
  for (const id of ids) stop(id, { sync: true, note });
  return ids;
}

// Copy a chat so a new message can branch off without changing the original. The CLI's
// --fork-session gives the copy its own Claude session on its first turn.
function fork(id) {
  const src = store.get(id);
  if (!src) throw new Error('No such session');
  if (!src.claudeSessionId) throw new Error('This chat has no Claude conversation yet, so there is nothing to fork');
  if (src.demo) throw new Error('Demo chats cannot be forked');
  const s = store.create({ title: P.short(`Fork of ${src.title}`, 70), cwd: src.cwd, repo: src.repo, icon: '⑂', parentId: null });
  const copy = JSON.parse(JSON.stringify(src.transcript)).filter((t) => t.kind !== 'thinking');
  for (const t of copy) {
    if (t.kind === 'approval' && t.state === 'pending') t.state = 'expired';
    if (t.kind === 'suggestion' && (t.state === 'open' || t.state === 'accepting')) t.state = 'expired';
    delete t.live;
    if (t.kind === 'agent' && t.status === 'running') t.status = 'stopped';
  }
  copy.push({ kind: 'note', text: `Forked from ${String(src.number).padStart(4, '0')} (${src.title}). Your next message branches off here; the original is unchanged.` });
  Object.assign(s, {
    transcript: copy,
    claudeSessionId: src.claudeSessionId,
    forkPending: true,
    forkAt: src.lastMessageUuid || undefined, // branch where the original is now, not where it is later
    forkOf: { id: src.id, number: src.number },
    lastMessageUuid: src.lastMessageUuid || null,
    prefs: src.prefs ? { ...src.prefs } : undefined,
    model: src.model,
    context: { ...src.context },
    sessionPerms: src.sessionPerms ? JSON.parse(JSON.stringify(src.sessionPerms)) : undefined,
    worktree: src.worktree ? { ...src.worktree, shared: true } : undefined,
  });
  store.save();
  emit(s);
  return s;
}

// Snapshots of rewound messages that nothing else (this chat, its forks) still uses.
function releaseDropped(s, dropped) {
  const snapsOf = (x) => [x.baseSnapshot, ...x.transcript.map((t) => t.snapshot)].filter(Boolean);
  const used = new Set(store.sessions().flatMap((o) => snapsOf(o).map((n) => n.commit)));
  const free = dropped.map((t) => t.snapshot).filter((n) => n && !used.has(n.commit));
  if (free.length) snapshot.release(free).catch(() => {});
}

// The chat's folder relative to the repository top, with /, or '' for the whole repository.
function withinOf(s, top) {
  try {
    const rel = path.relative(fs.realpathSync.native(top), fs.realpathSync.native(s.cwd)).split(path.sep).join('/');
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : '';
  } catch {
    return '';
  }
}
// Another chat with a turn running in the same checkout.
function othersRunningIn(s, top) {
  const norm = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const t = norm(top);
  for (const id of running.keys()) {
    if (id === s.id) continue;
    const o = store.get(id);
    if (!o || !o.cwd) continue;
    const c = norm(o.cwd);
    if (c === t || c.startsWith(t + path.sep)) return o;
  }
  return null;
}

// What rewinding the files to before this message would change, without changing anything.
async function rewindPreview(id, itemId) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  const item = s.transcript.find((t) => t.kind === 'user' && t.id === itemId);
  if (!item) throw new Error('That message is no longer in this chat');
  if (!item.snapshot) return { snapshot: false, reason: item.snapshotSkipped || null };
  const p = await snapshot.plan(item.snapshot, { within: withinOf(s, item.snapshot.top) });
  const other = othersRunningIn(s, item.snapshot.top);
  return { snapshot: true, restored: p.restored, removed: p.removed, movedFrom: p.movedFrom || null, busy: other ? `Chat ${other.number} is working in this repository` : null };
}

// Rewind to just before one of your messages: the files (from the snapshot taken before that
// turn), the conversation (Claude forgets that message and everything after it), or both.
async function rewind(id, itemId, { files = true, conversation = true } = {}) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  if (running.has(id)) throw new Error('Claude is working in this chat. Stop the turn first.');
  if (!files && !conversation) throw new Error('Choose what to rewind');
  const idx = s.transcript.findIndex((t) => t.kind === 'user' && t.id === itemId);
  const item = s.transcript[idx];
  if (!item) throw new Error('That message is no longer in this chat');
  if (item.steer && conversation) throw new Error('That message was sent while Claude was working, so there is no point to rewind the conversation to. Rewind to the message that started that turn instead.');
  let restored = null;
  if (files) {
    if (!item.snapshot) throw new Error(item.snapshotSkipped ? `No snapshot was taken before that message: ${item.snapshotSkipped}.` : 'No snapshot was taken before that message, so its files cannot be rewound. Rewind the conversation only.');
    const other = othersRunningIn(s, item.snapshot.top);
    if (other) throw new Error(`Chat ${other.number} (${P.short(other.title, 40)}) is working in this repository. Rewinding files now could undo its edits; wait for it or stop it first.`);
    restored = await snapshot.restore(item.snapshot, { within: withinOf(s, item.snapshot.top) });
  }
  const quote = P.short(item.text || 'that message', 80);
  const skippedNote = restored && restored.skipped && restored.skipped.length ? `; left alone: ${restored.skipped.slice(0, 5).join(', ')}${restored.skipped.length > 5 ? ` and ${restored.skipped.length - 5} more` : ''}` : '';
  const fileNote = restored ? ` Files restored (${restored.restored.length} put back, ${restored.removed.length} removed${skippedNote}${restored.movedFrom ? `; the branch moved back from ${restored.movedFrom.slice(0, 7)}, recover it with git reset --hard ${restored.movedFrom.slice(0, 7)}` : ''}).` : '';
  if (conversation) {
    const dropped = s.transcript.slice(idx);
    s.transcript = s.transcript.slice(0, idx);
    s.transcript.push({ kind: 'note', text: `Rewound to before “${quote}”.${fileNote}${files ? '' : ' Files were left as they are.'}` });
    // Claude's side: continue from just before that message, in a new branch of the conversation.
    s.claudeSessionId = item.sessionBefore || null;
    s.lastMessageUuid = item.resumeAt || null;
    // Always branch, never write into the old conversation (which may be another chat's).
    s.forkPending = !!(item.sessionBefore && (item.resumeAt || item.forkPendingBefore));
    s.forkAt = item.resumeAt || item.forkAtBefore || undefined;
    if (!s.forkPending || !s.forkAt) delete s.forkAt;
    releaseDropped(s, dropped);
    for (const t of s.transcript) if (t.kind === 'agent' && t.status === 'running') t.status = 'stopped';
    s.todos = [];
    for (const t of dropped) if (t.kind === 'approval' && t.state === 'pending') pending.delete(t.id);
    s.needsApproval = 0;
    s.questions = 0;
    s.choice = null;
  } else {
    s.transcript.push({ kind: 'note', text: `Files rewound to before “${quote}”.${fileNote} The conversation is unchanged, so Claude still remembers what it did.` });
  }
  touch(s, { status: 'ready' });
  return { text: item.text, images: item.images || [], restored };
}

const api = { send, resumeRepair, stop, stopAll, isRunning, onChange, onUsage, onTurnEnd, usage, handleEvent, answer, userMessage, fork, rewind, rewindPreview, restoreProtected, notePorts, watchdogContinue, expirePending, runningIds: () => [...running.keys()] };
suggest.useRunner(api);
insights.useSuggestions(suggest);
module.exports = api;
