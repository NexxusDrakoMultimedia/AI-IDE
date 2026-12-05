'use strict';
// A log of estimated spend, one entry per Claude call, for the spend history and daily budget.
// Amounts are Claude Code's estimates (total_cost_usd), not charges.

const store = require('./store');
const config = require('./config');

const KEEP_DAYS = 120;
const listeners = new Set();
const KINDS = ['chat', 'miner', 'topic', 'commit', 'pr'];
const MIN_PACE_MS = 30 * 60e3; // too little spend history today to say how fast it is going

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

const tok = (n) => (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

// Where the rest of today is heading: spend so far, the pace since the first spend today, the
// end-of-day projection and, with a budget, when it would run out. Quiet starts (under half an
// hour of history) are not extrapolated.
function forecast(now = Date.now()) {
  const from = dayStart(now);
  const next = new Date(from);
  next.setDate(next.getDate() + 1);
  const end = next.getTime();
  const todays = log().filter((e) => e.t >= from && e.t <= now);
  const spent = todays.reduce((n, e) => n + e.u, 0);
  const budget = config.get('dailyBudgetUsd') || 0;
  const span = todays.length ? now - todays[0].t : 0;
  const perHour = span >= MIN_PACE_MS ? spent / (span / 3600e3) : 0;
  const projected = spent + perHour * ((end - now) / 3600e3);
  let runsOutAt = null;
  if (budget > 0 && perHour > 0 && spent < budget) {
    const t = now + ((budget - spent) / perHour) * 3600e3;
    if (t < end) runsOutAt = Math.round(t);
  }
  return { spent, perHour, projected, budget, runsOutAt, over: budget > 0 && projected > budget };
}

// `model`, `effort` and `tokens` ({ input, output, cacheRead, cacheWrite }) are optional.
function record({ session, kind = 'chat', usd, model, effort, tokens }) {
  if (!(usd > 0) || !Number.isFinite(usd)) return;
  const entries = log();
  const before = today();
  const e = { t: Date.now(), s: session ? session.id : null, r: session ? session.repo : null, k: KINDS.includes(kind) ? kind : 'chat', u: Math.round(usd * 1e6) / 1e6 };
  if (model) e.m = String(model).slice(0, 80);
  if (effort) e.f = String(effort).slice(0, 20);
  if (tokens) Object.assign(e, { i: tok(tokens.input), o: tok(tokens.output), cr: tok(tokens.cacheRead), cw: tok(tokens.cacheWrite) });
  entries.push(e);
  const cutoff = Date.now() - KEEP_DAYS * 86400e3;
  if (entries.length && entries[0].t < cutoff) store.load().spend = entries.filter((e) => e.t >= cutoff);
  store.save();
  const budget = config.get('dailyBudgetUsd');
  const after = before + usd;
  if (budget > 0 && before < budget && after >= budget) listeners.forEach((fn) => fn({ type: 'budget', spent: after, budget }));
  else if (budget > 0 && after < budget && config.get('dailyBudgetForecast')) {
    // An early warning, once a day: only the first time the pace points over the budget.
    const st = store.load();
    const f = forecast();
    if (f.over && st.spendForecastDay !== dayKey(Date.now())) {
      st.spendForecastDay = dayKey(Date.now());
      store.save();
      listeners.forEach((fn) => fn({ type: 'forecast', spent: f.spent, budget, projected: f.projected, runsOutAt: f.runsOutAt }));
    }
  }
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
  const byModel = new Map();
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
    const mk = `${e.m || ''}\n${e.f || ''}`;
    let m = byModel.get(mk);
    if (!m) byModel.set(mk, (m = { model: e.m || 'Unknown', effort: e.f || '', usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 }));
    m.usd += e.u;
    m.calls++;
    m.input += e.i || 0;
    m.output += e.o || 0;
    m.cacheRead += e.cr || 0;
    m.cacheWrite += e.cw || 0;
  }
  const models = [...byModel.values()]
    .map((m) => {
      const prompt = m.input + m.cacheRead + m.cacheWrite;
      return { ...m, cacheHitRate: prompt > 0 ? m.cacheRead / prompt : null };
    })
    .sort((a, b) => b.usd - a.usd);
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
    models,
    forecast: forecast(),
    since: from,
  };
}

const onEvent = (fn) => listeners.add(fn);
module.exports = { record, summary, forecast, today, overBudget, onEvent, KINDS, dayKey };
