'use strict';
// Scheduled chats: a message sent to a chat hourly, daily, on weekdays or weekly.
// Times are in the server's local time zone. A run is skipped (with a note in the chat)
// when the chat is busy, waiting on an approval, or schedules are paused in Settings.

const store = require('./store');
const config = require('./config');

const EVERY = ['hourly', 'daily', 'weekdays', 'weekly'];
const CATCH_UP_MS = 6 * 3600e3; // a run missed while the server was down is made up within this window

function validate(body) {
  const every = String(body.every || '');
  if (!EVERY.includes(every)) throw new Error('Choose how often: hourly, daily, weekdays or weekly');
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(body.time || ''));
  if (!m) throw new Error('Choose a time as HH:MM');
  const day = Number(body.day);
  if (every === 'weekly' && !(Number.isInteger(day) && day >= 0 && day <= 6)) throw new Error('Choose a day of the week');
  const text = String(body.text || '').trim();
  // With a playbook the text is its task (it may be empty when the playbook needs none).
  // A repository playbook arrives pinned with a copy of its steps (see playbooks.pin).
  const playbook = body.playbook && body.playbook.id ? { id: String(body.playbook.id).slice(0, 100), ...(Array.isArray(body.playbook.steps) ? { name: String(body.playbook.name || '').slice(0, 80), steps: body.playbook.steps } : {}) } : null;
  if (!text && !playbook) throw new Error('Write the message to send');
  if (text.length > 20_000) throw new Error('That message is too long');
  return { enabled: body.enabled !== false, every, time: m[0], day: every === 'weekly' ? day : null, text, playbook };
}

// The first run time strictly after `from`.
function nextRun(sc, from = Date.now()) {
  const [h, min] = sc.time.split(':').map(Number);
  const d = new Date(from);
  d.setSeconds(0, 0);
  if (sc.every === 'hourly') {
    d.setMinutes(min);
    // Step in real hours, not wall-clock ones, so the repeated hour at a DST change still runs.
    while (d.getTime() <= from) d.setTime(d.getTime() + 3600e3);
    return d.getTime();
  }
  d.setHours(h, min, 0, 0);
  for (let i = 0; i < 8; i++) {
    const ok = d.getTime() > from && (sc.every === 'daily' || (sc.every === 'weekdays' && d.getDay() >= 1 && d.getDay() <= 5) || (sc.every === 'weekly' && d.getDay() === sc.day));
    if (ok) return d.getTime();
    d.setDate(d.getDate() + 1);
    d.setHours(h, min, 0, 0); // keep the wall-clock time across DST changes
  }
  return d.getTime();
}

function set(s, body) {
  if (body.remove) {
    delete s.schedule;
  } else {
    const sc = validate(body);
    s.schedule = { ...sc, lastRun: (s.schedule && s.schedule.lastRun) || null, nextRun: sc.enabled ? nextRun(sc) : null };
  }
  store.save();
  return s;
}

let timer = null;
let deps = null;
const when = (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

function tick(now = Date.now()) {
  for (const s of store.sessions()) {
    const sc = s.schedule;
    if (!sc || !sc.enabled || !sc.nextRun || sc.nextRun > now) continue;
    const due = sc.nextRun;
    sc.nextRun = nextRun(sc, now);
    let skipped = null;
    if (now - due > CATCH_UP_MS) skipped = 'the server was not running';
    else if (config.get('schedulesPaused')) skipped = 'schedules are paused in Settings';
    else if (deps.isRunning(s.id) || s.status === 'working') skipped = 'the chat was busy';
    else if (s.needsApproval) skipped = 'the chat was waiting on an approval';
    else if (s.setup && (s.setup.state === 'running' || s.setup.state === 'failed')) skipped = 'the worktree setup has not finished';
    else if (config.get('unattendedRequireWorktree') && !(s.worktree && !s.worktree.removed)) skipped = 'unattended runs need a chat with its own worktree (Settings → Safety & watchdog)';
    if (skipped) {
      s.transcript.push({ kind: 'note', text: `⏰ Skipped the scheduled run for ${when(due)}: ${skipped}. Next: ${when(sc.nextRun)}.` });
      store.save();
      deps.changed(s);
      continue;
    }
    sc.lastRun = now;
    if (s.status === 'closed') s.status = 'ready';
    s.transcript.push({ kind: 'note', text: `⏰ Scheduled run (${when(due)}). Next: ${when(sc.nextRun)}.` });
    const failed = (e) => {
      s.transcript.push({ kind: 'warning', title: 'The scheduled run could not start', sub: e.message });
      store.save();
      deps.changed(s);
    };
    try {
      const p = sc.playbook && deps.playbook ? deps.playbook(s, sc.playbook, sc.text, { unattended: true }) : deps.send(s.id, sc.text, { unattended: true });
      if (p && typeof p.then === 'function') p.catch(failed);
    } catch (e) {
      failed(e);
    }
  }
}

function start(d, everyMs = 30_000) {
  deps = d;
  clearInterval(timer);
  timer = setInterval(() => {
    try {
      tick();
    } catch (e) {
      console.error('schedule tick failed:', e);
    }
  }, everyMs);
  timer.unref();
}
function stop() {
  clearInterval(timer);
}

module.exports = { validate, nextRun, set, tick, start, stop, EVERY };
