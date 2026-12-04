'use strict';
// "Since you left": what every chat did after a moment in time, on one screen. Built from
// what the server already keeps: transcript items (each has `at`, or `ts` stamped when it was
// first sent to the page), checks, pull requests and the spend log.

const store = require('./store');

const when = (t) => t.at || t.ts || 0;
const num = (s) => String(s.number).padStart(4, '0');

// Give every transcript item a time, so the briefing can tell old from new. Items are added
// at the end, so stop at the first one already stamped. An item with its own fresh `at` can
// sit after unstamped ones pushed in the same moment (a stop note, then the watchdog card),
// so walk past it; an older `at` means the items before it were seen already.
function stamp(s, now = Date.now()) {
  const t = s && s.transcript;
  if (!Array.isArray(t)) return;
  for (let i = t.length - 1; i >= 0; i--) {
    if (t[i].ts) break;
    if (t[i].at) {
      if (t[i].at < now - 60_000) break;
      continue;
    }
    t[i].ts = now;
  }
}

function compute(since, { sessions = store.sessions(), spend = store.load().spend || [] } = {}) {
  since = Number(since) || 0;
  const costBy = new Map();
  for (const e of spend) if (e.t >= since && e.s) costBy.set(e.s, (costBy.get(e.s) || 0) + e.u);
  const rows = [];
  for (const s of sessions) {
    if (s.demo || s.archived) continue;
    const fresh = (s.transcript || []).filter((t) => when(t) > since);
    const cost = costBy.get(s.id) || 0;
    const waiting = s.needsApproval ? 'approval' : s.status === 'waiting' ? 'reply' : null;
    if (!fresh.length && !cost && !(s.endedAt > since)) continue;
    const users = fresh.filter((t) => t.kind === 'user' && !t.steer);
    const events = [];
    for (const t of fresh) {
      if (t.kind === 'note' && /^(Merged|Committed|Pushed|Synced|Opened pull request|Removed the worktree|Stopped by watchdog|Spend limit reached|Denied “)/.test(t.text)) events.push({ kind: 'note', text: t.text });
      else if (t.kind === 'warning') events.push({ kind: 'problem', text: `${t.title}${t.sub ? `: ${t.sub}` : ''}` });
      else if (t.kind === 'watchdog' && !t.resolved) events.push({ kind: 'problem', text: `Watchdog: ${t.reason}` });
    }
    const claims = fresh.filter((t) => t.kind === 'assistant' && Array.isArray(t.claims)).flatMap((t) => t.claims).filter((c) => c.state !== 'verified');
    for (const c of claims.slice(-2)) events.push({ kind: 'problem', text: `Said “${c.quote}” — ${c.state === 'none' ? 'no matching run in that turn' : c.state === 'stale' ? 'files were edited after the run' : 'the last run failed'}` });
    const reply = [...fresh].reverse().find((t) => t.kind === 'assistant');
    rows.push({
      id: s.id,
      number: s.number,
      title: s.title,
      icon: s.icon,
      repo: s.repo || null,
      status: s.status,
      waiting,
      turns: users.length,
      done: users.filter((t) => t.done === true).length,
      failed: users.filter((t) => t.done === false).length,
      cost: Math.round(cost * 10000) / 10000,
      checks: s.checks && s.checks.at > since ? s.checks.state : null,
      pr: s.pr ? { number: s.pr.number, state: s.pr.state, checks: s.pr.checks || null } : null,
      events: events.slice(-6),
      reply: reply ? String(reply.text).replace(/\s+/g, ' ').slice(0, 300) : null,
      endedAt: s.endedAt || null,
    });
  }
  // Waiting on you first, then problems, then the most recent.
  const rank = (r) => (r.waiting ? 0 : r.failed || r.events.some((e) => e.kind === 'problem') || r.checks === 'fail' ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || (b.endedAt || 0) - (a.endedAt || 0));
  const totals = {
    chats: rows.length,
    turns: rows.reduce((n, r) => n + r.turns, 0),
    cost: Math.round(rows.reduce((n, r) => n + r.cost, 0) * 10000) / 10000,
    waiting: rows.filter((r) => r.waiting).length,
    problems: rows.filter((r) => rank(r) === 1).length,
  };
  return { since, now: Date.now(), totals, rows };
}

// Unread: the chat finished a turn (or needs an approval) since you last looked at it.
const unread = (s) => !s.demo && !s.archived && ((s.endedAt || 0) > (s.seenAt || 0) || (!!s.needsApproval && (s.lastActivity || 0) > (s.seenAt || 0)));

module.exports = { compute, stamp, unread, num };
