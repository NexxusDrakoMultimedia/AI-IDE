'use strict';
// The watchdog stops a turn that runs away: too long, too many tool calls, the same call
// over and over (a test failing the same way, a file flipping between two versions), or a
// chat that has spent its own budget. Unattended turns (scheduled runs, chats marked
// unattended) get stricter limits, since nobody is watching them.

const crypto = require('crypto');
const config = require('./config');

function limits(unattended) {
  const minutes = config.get('watchdogMinutes');
  const tools = config.get('watchdogToolCalls');
  const repeats = config.get('watchdogRepeats');
  if (!unattended) return { minutes, tools, repeats };
  // Half the time and tool calls, and fewer repeats, when nobody is watching (0 stays off).
  return { minutes: minutes ? Math.max(5, Math.round(minutes / 2)) : 30, tools: tools ? Math.max(20, Math.round(tools / 2)) : 200, repeats: repeats ? Math.min(repeats, 4) : 4 };
}

// One per turn (CLI process).
// Edits change the code, so a test run after one is a new attempt, not a repeat.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function create({ unattended = false, now = Date.now() } = {}) {
  const lim = limits(unattended);
  const seen = new Map(); // call key → count
  const editKeys = new Set();
  let tools = 0;
  return {
    unattended,
    limits: lim,
    startedAt: now,
    // A tool call (Claude's own, or a subagent's with scope set to that subagent). Returns a
    // reason to stop, or null. Repeats count per scope, and an edit in a scope clears that
    // scope's counts of other calls (the same edit made over and over still counts).
    tool(name, input, scope = '') {
      tools++;
      if (lim.tools && tools > lim.tools) return `more than ${lim.tools} tool calls in one turn`;
      if (!lim.repeats) return null;
      const key = `${scope}\0` + crypto.createHash('sha1').update(`${name}\0${JSON.stringify(input || {})}`).digest('hex');
      if (EDIT_TOOLS.has(name)) {
        for (const k of seen.keys()) if (k.startsWith(`${scope}\0`) && !editKeys.has(k)) seen.delete(k);
        editKeys.add(key);
      }
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      if (n >= lim.repeats) return `the same ${name} call ${n} times${name === 'Bash' && input && input.command ? ` (${String(input.command).slice(0, 80)})` : ''}`;
      return null;
    },
    // Called every few seconds. waiting: the turn is waiting for your approval, which does
    // not count against an attended turn's time.
    time(at = Date.now(), { waitingMs = 0 } = {}) {
      if (!lim.minutes) return null;
      const used = at - this.startedAt - (unattended ? 0 : waitingMs);
      return used > lim.minutes * 60e3 ? `the turn ran longer than ${lim.minutes} minutes` : null;
    },
    count: () => tools,
  };
}

// The chat's own spending limit: { over, limit, spent } — spending counts from s.costLimitFrom
// (set when you continue past the limit).
function chatBudget(s) {
  const limit = config.get('chatBudgetUsd');
  if (!(limit > 0)) return null;
  const spent = (s.cost || 0) - (s.costLimitFrom || 0);
  return spent >= limit ? { over: true, limit, spent } : null;
}

module.exports = { create, limits, chatBudget };
