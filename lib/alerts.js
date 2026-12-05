'use strict';
// Alerts that leave the machine: a POST to an ntfy topic, a Slack or Discord webhook, or any
// URL that takes JSON, when a chat finishes, stops, fails or waits on an approval.
//
// Alerts come from state, not events: scan(s) works out what a chat is showing now (each with
// a stable key, such as the watchdog card's id) and sends the ones it has not sent before. So
// a restart or a missed event never repeats or loses one, and every chat on the server is
// checked again every 30 seconds for approvals that have waited too long.
//
// Presence: the page reports whether it is visible. "Away" means no IDE tab has been visible
// for the last 90 seconds.

const http = require('http');
const https = require('https');
const config = require('./config');
const store = require('./store');
const secrets = require('./secrets');
const actions = require('./actions');
const webpush = require('./webpush');

const KEEP_KEYS = 60; // keys remembered per chat
const seen = new Map(); // presence: client id → { visible, at }
let deps = { port: 4317, host: '127.0.0.1' };
let lastPresent = Date.now();

function init(d) {
  deps = { ...deps, ...d };
}

// Presence ---------------------------------------------------------------------------------
function beat(id, visible) {
  id = String(id || '').slice(0, 64);
  if (!id) return;
  seen.set(id, { visible: !!visible, at: Date.now() });
  if (visible) lastPresent = Date.now();
  if (seen.size > 200) seen.delete(seen.keys().next().value);
}
function away(now = Date.now()) {
  for (const v of seen.values()) if (v.visible && now - v.at < 90_000) return false;
  return true;
}
// When someone last had the IDE open and visible.
const presentAt = () => (away() ? lastPresent : Date.now());

// What to send --------------------------------------------------------------------------------
const num = (s) => String(s.number).padStart(4, '0');
const isUnattended = (s) => {
  if (s.unattended) return true;
  const last = [...s.transcript].reverse().find((t) => t.kind === 'user' && !t.steer);
  return !!(last && last.unattended);
};

// Every alert a chat is showing now: [{ key, kind, title, text, problem }].
function pendingFor(s, now = Date.now()) {
  const out = [];
  if (s.demo || s.archived) return out;
  const wait = config.get('alertApprovalMin') * 60e3;
  for (const t of s.transcript) {
    if (t.kind === 'approval' && t.state === 'pending' && now - (t.at || now) >= wait) out.push({ key: `ap:${t.id}`, kind: 'approval', approvalId: t.id, title: `${num(s)} needs an approval`, text: t.summary || 'Claude is asking before it goes on' });
  }
  const users = s.transcript.filter((t) => t.kind === 'user' && !t.steer);
  const last = users[users.length - 1];
  const after = (t) => !last || s.transcript.indexOf(t) > s.transcript.indexOf(last);
  for (const t of s.transcript) {
    if (t.kind === 'watchdog' && !t.resolved && after(t)) out.push({ key: `wd:${t.id}`, kind: 'watchdog', problem: true, title: t.limitOnly ? `${num(s)} reached its spend limit` : `${num(s)} was stopped by the watchdog`, text: t.reason });
  }
  if (s.status !== 'working' && last && s.endedAt && s.endedAt >= (last.at || 0)) {
    const failed = s.transcript.slice(s.transcript.indexOf(last)).some((t) => t.kind === 'warning' && /stopped with an error|Could not start/.test(t.title || ''));
    const blocked = s.transcript.slice(s.transcript.indexOf(last)).find((t) => t.kind === 'warning' && t.blocked);
    if (blocked) out.push({ key: `blocked:${last.id}`, kind: 'blocked', problem: true, title: `${num(s)}: turn blocked, no snapshot`, text: blocked.sub || '' });
    else if (failed) out.push({ key: `fail:${last.id}`, kind: 'failed', problem: true, title: `${num(s)}: the turn failed`, text: s.title });
    else if (!out.some((a) => a.kind === 'watchdog')) {
      const reply = [...s.transcript].reverse().find((t) => t.kind === 'assistant');
      out.push({ key: `done:${last.id}`, kind: 'done', title: s.status === 'waiting' ? `${num(s)} is waiting on you` : `${num(s)} finished`, text: String((reply && reply.text) || s.title).replace(/\s+/g, ' ').slice(0, 280) });
    }
  }
  if (isUnattended(s)) {
    for (const t of s.transcript) if (t.kind === 'protected' && t.state === 'flagged' && after(t)) out.push({ key: `prot:${t.id}`, kind: 'protected', problem: true, title: `${num(s)}: protected files were changed`, text: t.sub || '' });
  }
  if (s.setup && s.setup.state === 'failed') out.push({ key: `setup:${s.setup.startedAt}`, kind: 'setup', problem: true, title: `${num(s)}: worktree setup failed`, text: s.setup.error || '' });
  if (s.checks && (s.checks.state === 'fail' || s.checks.state === 'error') && s.checks.at) out.push({ key: `checks:${s.checks.at}`, kind: 'checks', problem: true, title: `${num(s)}: checks failed`, text: s.checks.command || '' });
  if (s.pr && s.pr.state === 'OPEN' && s.pr.checks && s.pr.checks.fail) out.push({ key: `prfail:${s.pr.number}:${(s.pr.failing || []).map((f) => f.name).join(',')}`, kind: 'pr', problem: true, title: `${num(s)}: PR #${s.pr.number} checks failed`, text: (s.pr.failing || []).map((f) => f.name).join(', ') });
  if (s.pr && Array.isArray(s.pr.threads)) {
    const fresh = s.pr.threads.filter((t) => !t.resolved && !t.sentAt && t.comments && t.comments.length);
    if (fresh.length) out.push({ key: `prc:${s.pr.number}:${fresh.map((t) => t.comments[t.comments.length - 1].id).join(',')}`, kind: 'comments', title: `${num(s)}: ${fresh.length} review comment${fresh.length === 1 ? '' : 's'} on PR #${s.pr.number}`, text: fresh[0].comments[fresh[0].comments.length - 1].body.slice(0, 200) });
  }
  return out;
}

function inQuietHours(spec, d = new Date()) {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(String(spec || ''));
  if (!m) return false;
  const [a, b, h] = [Number(m[1]) % 24, Number(m[2]) % 24, d.getHours()];
  return a === b ? false : a < b ? h >= a && h < b : h >= a || h < b;
}

// Should this alert go out now?
function wanted(s, a) {
  if (!config.get('alertUrl') && !webpush.any()) return false;
  if (a.kind === 'done' && !config.get('alertDone')) return false;
  if (a.problem && !config.get('alertProblems')) return false;
  if (inQuietHours(config.get('alertQuietHours'))) return false;
  const when = config.get('alertWhen');
  if (when === 'always') return true;
  if (isUnattended(s)) return true;
  return when === 'away' && away();
}

// Check one chat: send what is new, remember every key it shows (sent or not wanted), so an
// alert is never sent late for something that happened while alerts were off or you were here.
function scan(s, { send = true } = {}) {
  if (!s || !Array.isArray(s.transcript)) return [];
  const keys = new Set(s.alerted || []);
  const fresh = pendingFor(s).filter((a) => !keys.has(a.key));
  if (!fresh.length) return [];
  const sent = [];
  for (const a of fresh) {
    keys.add(a.key);
    if (send && wanted(s, a)) {
      sent.push(a);
      deliver(s, a).catch((e) => console.error(`Alert not sent: ${e.message}`));
    }
  }
  s.alerted = [...keys].slice(-KEEP_KEYS);
  store.save();
  return sent;
}

// An alert that belongs to no chat (the spend forecast). Same switches as chat alerts: needs a
// place to send to, problem alerts on and outside quiet hours; sent whether or not you are here.
function notify(a) {
  if (!config.get('alertUrl') && !webpush.any()) return false;
  if (a.problem && !config.get('alertProblems')) return false;
  if (inQuietHours(config.get('alertQuietHours'))) return false;
  deliver(null, a).catch((e) => console.error(`Alert not sent: ${e.message}`));
  return true;
}

// Delivery -------------------------------------------------------------------------------------
const baseUrl = () => String(config.get('publicUrl') || '').replace(/\/+$/, '') || `http://${/:/.test(deps.host) ? `[${deps.host}]` : deps.host === '0.0.0.0' ? '127.0.0.1' : deps.host}:${deps.port}`;
function linkFor(s) {
  return `${baseUrl()}/?chat=${encodeURIComponent(s.id)}`;
}
// Allow and Deny links for an approval alert, when turned on: { allow, deny } URLs (allow is
// null for a dangerous command), or null.
function actionLinks(s, a) {
  if (a.kind !== 'approval' || !config.get('alertActions') || !s) return null;
  const card = s.transcript.find((t) => t.kind === 'approval' && t.id === a.approvalId && t.state === 'pending');
  if (!card) return null;
  const t = actions.mint(s, card);
  // Absolute links for the alert address; paths for push, which the service worker resolves
  // against the address the IDE was installed from (the public address may not be set).
  return { allow: t.allow ? `${baseUrl()}/act/${t.allow}` : null, deny: `${baseUrl()}/act/${t.deny}`, allowPath: t.allow ? `act/${t.allow}` : null, denyPath: `act/${t.deny}`, confirm: t.confirm, detail: t.detail };
}
function formatOf(url) {
  const u = new URL(url);
  if (/(^|\.)ntfy\.sh$/.test(u.hostname) || /ntfy/.test(u.hostname)) return 'ntfy';
  if (u.hostname === 'hooks.slack.com') return 'slack';
  if (/(^|\.)discord(app)?\.com$/.test(u.hostname) && u.pathname.startsWith('/api/webhooks')) return 'discord';
  return 'json';
}
// The request for an alert: { url, headers, body }.
// acts: { allow, deny } action URLs for an approval (see actionLinks), or null.
function request(url, s, a, acts = null) {
  const link = s ? linkFor(s) : String(config.get('publicUrl') || '') || null;
  const title = secrets.redact(a.title);
  const text = secrets.redact(a.text || '');
  const fmt = formatOf(url);
  if (fmt === 'ntfy') {
    // ntfy headers must be plain ASCII; the body carries the full text. Its http actions are
    // sent by the ntfy app itself, as a POST, which is what the action link needs.
    const ascii = (v) => String(v).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
    // Allow for a command or a change opens the page that shows it exactly, with the button.
    const allowBtn = acts && acts.allow && (acts.confirm ? `view, Allow…, ${acts.allow}` : `http, Allow, ${acts.allow}, method=POST, clear=true`);
    const btns = acts ? [allowBtn, `http, Deny, ${acts.deny}, method=POST, clear=true`, link && `view, Open, ${link}`].filter(Boolean).join('; ') : '';
    return { url, headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: ascii(title), Tags: a.problem ? 'warning' : a.kind === 'approval' ? 'raising_hand' : 'white_check_mark', ...(a.kind === 'approval' || a.problem ? { Priority: 'high' } : {}), ...(link ? { Click: link } : {}), ...(btns ? { Actions: btns } : {}) }, body: withDetail(text || title, acts) };
  }
  // Chat apps get links; each opens a page with the button (opening a link never answers).
  const linkLine = (fmtLink) => (acts ? `\n${[acts.allow && fmtLink(acts.allow, 'Allow…'), fmtLink(acts.deny, 'Deny…')].filter(Boolean).join(' · ')}` : '');
  const exact = acts && acts.detail ? `\n${acts.detail.slice(0, 600)}` : '';
  if (fmt === 'slack') return { url, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `*${title}*${text ? `\n${text}` : ''}${exact ? `\n\`\`\`${exact.replace(/```/g, "'''")}\`\`\`` : ''}${link ? `\n<${link}|Open in the IDE>` : ''}${linkLine((u, l) => `<${u}|${l}>`)}` }) };
  if (fmt === 'discord') return { url, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: `**${title}**${text ? `\n${text}` : ''}${exact ? `\n\`\`\`${exact.replace(/```/g, "'''")}\`\`\`` : ''}${link ? `\n${link}` : ''}${linkLine((u, l) => `${l} <${u}>`)}`.slice(0, 1900), allowed_mentions: { parse: [] } }) };
  return { url, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: a.kind, title, text, chat: s ? { id: s.id, number: s.number, title: secrets.redact(s.title), repo: s.repo || null } : null, url: link, ...(acts ? { actions: { allow: acts.allow, deny: acts.deny }, detail: acts.detail } : {}), at: new Date().toISOString() }) };
}
// The exact command or change under the alert's text, so you see what you would allow.
function withDetail(text, acts) {
  return acts && acts.detail ? `${text}\n\n${acts.detail.slice(0, 1000)}` : text;
}
// The push notification for an alert. Links are relative: the service worker resolves them
// against the address this device installed the IDE from.
function pushMessage(s, a, acts = null) {
  return {
    title: secrets.redact(a.title),
    body: withDetail(secrets.redact(a.text || ''), acts).slice(0, 400),
    url: s ? `./?chat=${encodeURIComponent(s.id)}` : './',
    tag: s ? `${s.id}:${a.kind}` : a.kind || 'test',
    urgent: a.kind === 'approval' || !!a.problem,
    // An approval is gone within hours; an old one is not worth delivering.
    ...(acts ? { ttl: Math.round(actions.TTL_MS / 1000) } : {}),
    // Allow for a command or a change opens the page that shows it exactly (open: true).
    actions: acts ? [acts.allowPath && { action: 'allow', title: acts.confirm ? 'Allow…' : 'Allow', url: acts.allowPath, open: !!acts.confirm }, { action: 'deny', title: 'Deny', url: acts.denyPath }].filter(Boolean) : [],
  };
}
function post({ url, headers, body }, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new Error('The alert address is not a valid URL'));
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return reject(new Error('The alert address must start with https:// or http://'));
    const lib = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(body);
    const req = lib.request(u, { method: 'POST', headers: { ...headers, 'Content-Length': data.length, 'User-Agent': 'ai-ide' }, timeout: timeoutMs }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve({ status: res.statusCode }) : reject(new Error(`The alert address answered ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('The alert address did not answer in time')));
    req.on('error', reject);
    req.end(data);
  });
}
// To the alert address and to every push subscription. Both get the same action links, and
// using either spends both.
async function deliver(s, a) {
  const url = config.get('alertUrl');
  const acts = actionLinks(s, a);
  const jobs = [];
  if (url) jobs.push(post(request(url, s, a, acts)));
  if (webpush.any()) jobs.push(webpush.sendAll(pushMessage(s, a, acts)));
  const out = await Promise.allSettled(jobs);
  const bad = out.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return out.map((r) => r.value);
}
// Settings → Alerts → Send a test (to the address and to this browser's push, if any).
async function test() {
  const url = config.get('alertUrl');
  if (!url && !webpush.any()) throw new Error('Set an alert address, or turn on push for this browser, first');
  const a = { kind: 'test', title: 'Test alert from AI IDE', text: 'Alerts reach you here.' };
  const sent = webpush.any() ? await webpush.sendAll(pushMessage(null, a)) : 0;
  if (url) await post(request(url, null, a));
  return { pushed: sent };
}

// Remember what every chat shows now without sending, so turning alerts on (or a restart)
// does not send old news; then check every chat every 30 seconds.
let timer = null;
function start(everyMs = 30_000) {
  for (const s of store.sessions()) scan(s, { send: false });
  clearInterval(timer);
  timer = setInterval(() => {
    for (const s of store.sessions()) {
      try {
        scan(s);
      } catch (e) {
        console.error(`Alert scan: ${e.message}`);
      }
    }
  }, everyMs);
  timer.unref();
}
function stop() {
  clearInterval(timer);
  timer = null;
}

module.exports = { init, beat, away, presentAt, pendingFor, scan, wanted, request, pushMessage, actionLinks, formatOf, inQuietHours, linkFor, baseUrl, test, start, stop, isUnattended, post, notify };
