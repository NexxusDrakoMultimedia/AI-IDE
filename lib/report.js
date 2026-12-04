'use strict';
// Results: what the chats of the last 7, 30 or 90 days came to, per repository. How many
// were merged, still open or dropped, what a merged change cost, how often Claude's "the tests
// pass" held up, why the watchdog stopped turns, and the commands you denied most.
// Built only from what the IDE already keeps; nothing is sent anywhere.

const store = require('./store');

const MERGED = /^Merged \d+ commits? from /;

function outcome(s) {
  if (s.transcript.some((t) => t.kind === 'note' && MERGED.test(t.text || '')) || (s.pr && s.pr.state === 'MERGED')) return 'merged';
  if (s.archived || s.status === 'closed' || (s.worktree && s.worktree.removed)) return 'dropped';
  return 'open';
}
const costOf = (s) => (s.cost || 0) + (s.insightsCost || 0) + (s.suggestCost || 0);
// "Ran longer than 90 minutes" and "Ran longer than 30 minutes" count as one reason.
const reasonKey = (r) => String(r || 'Stopped').replace(/\$?\d[\d.,]*/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 120);
const commandOf = (t) => {
  const text = t.detail && t.detail.kind === 'command' ? t.detail.text : t.summary || t.tool || '';
  return String(text).split('\n')[0].trim().slice(0, 160);
};

function blank(name) {
  return { name, chats: 0, merged: 0, open: 0, dropped: 0, cost: 0, mergedCost: 0, turns: 0, turnMs: 0, claims: { verified: 0, contradicted: 0, none: 0, stale: 0 }, watchdog: new Map(), denied: new Map(), reviews: { 'looks-good': 0, concerns: 0, blocking: 0 }, checks: { pass: 0, fail: 0 } };
}
function addTo(r, s) {
  const o = outcome(s);
  r.chats++;
  r[o]++;
  const c = costOf(s);
  r.cost += c;
  if (o === 'merged') r.mergedCost += c;
  r.turns += s.transcript.filter((t) => t.kind === 'user' && !t.steer).length;
  r.turnMs += s.totalTurnMs || 0;
  for (const t of s.transcript) {
    if (t.kind === 'assistant' && Array.isArray(t.claims)) for (const cl of t.claims) if (cl.state in r.claims) r.claims[cl.state]++;
    if (t.kind === 'watchdog') r.watchdog.set(reasonKey(t.reason), (r.watchdog.get(reasonKey(t.reason)) || 0) + 1);
    if (t.kind === 'approval' && t.state === 'denied' && !t.timedOut) {
      const k = commandOf(t);
      if (k) r.denied.set(k, (r.denied.get(k) || 0) + 1);
    }
  }
  if (s.review && s.review.state === 'done' && s.review.verdict in r.reviews) r.reviews[s.review.verdict]++;
  if (s.checks && s.checks.state === 'pass') r.checks.pass++;
  if (s.checks && (s.checks.state === 'fail' || s.checks.state === 'error')) r.checks.fail++;
}
const top = (m, n = 8) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([text, count]) => ({ text, count }));
function finish(r) {
  const judged = r.claims.verified + r.claims.contradicted + r.claims.none + r.claims.stale;
  return {
    ...r,
    costPerMerged: r.merged ? r.mergedCost / r.merged : null,
    avgTurnMs: r.turns ? r.turnMs / r.turns : null,
    claimsHeld: judged ? r.claims.verified / judged : null,
    watchdog: top(r.watchdog),
    denied: top(r.denied),
  };
}

// days: 7, 30 or 90. sessions: for tests.
function compute(days = 30, { sessions = store.sessions(), now = Date.now() } = {}) {
  days = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  const since = now - days * 86400e3;
  const all = blank('All repositories');
  const byRepo = new Map();
  for (const s of sessions) {
    if (s.demo || (s.createdAt || 0) < since) continue;
    const name = s.repo || 'No repository';
    if (!byRepo.has(name)) byRepo.set(name, blank(name));
    addTo(byRepo.get(name), s);
    addTo(all, s);
  }
  return { days, since, all: finish(all), repos: [...byRepo.values()].map(finish).sort((a, b) => b.chats - a.chats) };
}

module.exports = { compute, outcome, reasonKey };
