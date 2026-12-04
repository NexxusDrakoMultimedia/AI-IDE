'use strict';
// A log of estimated spend, one entry per Claude call, for the spend history and daily budget.
// Amounts are Claude Code's estimates (total_cost_usd), not charges.

const store = require('./store');
const config = require('./config');

const KEEP_DAYS = 120;
const listeners = new Set();
const KINDS = ['chat', 'miner', 'topic', 'commit'];

function log() {
  const st = store.load();
  return (st.spend ||= []);
}
// Midnight in the server's time zone, so "today" matches the clock on the wall.
function dayStart(t = Date.now()) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function today() {
  const from = dayStart();
  return log().reduce((n, e) => (e.t >= from ? n + e.u : n), 0);
}

function record({ session, kind = 'chat', usd }) {
  if (!(usd > 0) || !Number.isFinite(usd)) return;
  const entries = log();
  const before = today();
  entries.push({ t: Date.now(), s: session ? session.id : null, r: session ? session.repo : null, k: KINDS.includes(kind) ? kind : 'chat', u: Math.round(usd * 1e6) / 1e6 });
  const cutoff = Date.now() - KEEP_DAYS * 86400e3;
  if (entries.length && entries[0].t < cutoff) store.load().spend = entries.filter((e) => e.t >= cutoff);
  store.save();
  const budget = config.get('dailyBudgetUsd');
  const after = before + usd;
  if (budget > 0 && before < budget && after >= budget) listeners.forEach((fn) => fn({ type: 'budget', spent: after, budget }));
}

// Refuse new chat turns when today's spend is over the budget and Settings says to stop.
function overBudget() {
  const budget = config.get('dailyBudgetUsd');
  return budget > 0 && config.get('dailyBudgetStop') && today() >= budget ? { spent: today(), budget } : null;
}

// Spend per day for the last `days` days, by kind; plus totals by repo and chat.
function summary(days = 30) {
  // Midnight `days - 1` calendar days ago (not 24-hour steps, which drift across DST).
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const from = start.getTime();
  const byDay = new Map();
  for (let i = 0; i < days; i++) {
    const t = from + i * 86400e3 + 12 * 3600e3; // noon, safe across DST
    byDay.set(dayKey(t), { day: dayKey(t), total: 0, ...Object.fromEntries(KINDS.map((k) => [k, 0])) });
  }
  const byRepo = new Map();
  const byChat = new Map();
  let total = 0;
  for (const e of log()) {
    if (e.t < from) continue;
    const d = byDay.get(dayKey(e.t));
    if (d) {
      d[e.k] += e.u;
      d.total += e.u;
    }
    total += e.u;
    const repo = e.r || 'Other';
    byRepo.set(repo, (byRepo.get(repo) || 0) + e.u);
    if (e.s) byChat.set(e.s, (byChat.get(e.s) || 0) + e.u);
  }
  const chats = [...byChat]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([id, usd]) => {
      const s = store.get(id);
      return { id, usd, title: s ? s.title : 'Deleted chat', number: s ? s.number : null, repo: s ? s.repo : null };
    });
  return {
    days: [...byDay.values()],
    total,
    today: today(),
    budget: config.get('dailyBudgetUsd') || 0,
    repos: [...byRepo].sort((a, b) => b[1] - a[1]).map(([repo, usd]) => ({ repo, usd })),
    chats,
    since: from,
  };
}

const onEvent = (fn) => listeners.add(fn);
module.exports = { record, summary, today, overBudget, onEvent, KINDS, dayKey };
