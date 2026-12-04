'use strict';
// Read-only share links: one chat, for someone without a login, until the link expires or you
// revoke it. The link holds a random token; only its hash is kept, in <data>/shares.json, so
// the file alone cannot be turned back into a working link. What it shows is copied out of the
// chat when someone opens it, with secrets redacted: your messages, Claude's replies, the steps'
// labels and notes, the cost, and (if you chose) the changes. It can never send, approve or
// change anything; the page has no other way into the IDE.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const secrets = require('./secrets');

const FILE = () => path.join(config.get('dataDir'), 'shares.json');
const EXPIRY = { '1h': 3600e3, '24h': 86400e3, '7d': 7 * 86400e3 };
const MAX = 200;
const MAX_ITEMS = 2000;
const MAX_DIFF = 300_000;
const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/;

let cache = null;
function load() {
  if (cache) return cache;
  try {
    const j = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    cache = Array.isArray(j.shares) ? j.shares : [];
  } catch {
    cache = [];
  }
  return cache;
}
function save() {
  const now = Date.now();
  cache = load().filter((x) => x.exp > now && !x.revoked);
  fs.mkdirSync(path.dirname(FILE()), { recursive: true });
  const tmp = `${FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ shares: cache }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

function create(s, { expires = '24h', includeDiff = false, label = '' } = {}) {
  if (!EXPIRY[expires]) throw new Error('Choose how long the link works: 1 hour, 24 hours or 7 days');
  const token = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  const list = load().filter((x) => x.exp > now && !x.revoked);
  if (list.length >= MAX) throw new Error(`At most ${MAX} share links at once; revoke some first`);
  const item = { id: crypto.randomUUID().slice(0, 8), hash: hashOf(token), sid: s.id, at: now, exp: now + EXPIRY[expires], includeDiff: !!includeDiff, label: String(label || '').trim().slice(0, 80), views: 0 };
  list.push(item);
  cache = list;
  save();
  return { ...publicOf(item), token, path: `/share/${token}` };
}
const publicOf = (x) => ({ id: x.id, sid: x.sid, at: x.at, exp: x.exp, includeDiff: x.includeDiff, label: x.label, views: x.views || 0, lastView: x.lastView || null });

function list(sid) {
  const now = Date.now();
  return load()
    .filter((x) => x.exp > now && !x.revoked && (!sid || x.sid === sid))
    .map(publicOf);
}
function revoke(id) {
  const x = load().find((y) => y.id === id);
  if (!x) throw Object.assign(new Error('That link no longer exists'), { status: 404 });
  x.revoked = true;
  save();
}
// A chat was deleted: its links stop working.
function removed(sid) {
  if (!load().some((x) => x.sid === sid)) return;
  cache = load().filter((x) => x.sid !== sid);
  save();
}

// The share for a token, if it still works.
function find(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const h = hashOf(token);
  const x = load().find((y) => y.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(y.hash), Buffer.from(h)));
  if (!x || x.revoked || x.exp <= Date.now()) return null;
  return x;
}

// What the page shows: a copy of the chat, redacted.
function itemsOf(s) {
  const r = (t) => secrets.redact(String(t || ''));
  const out = [];
  for (const t of s.transcript) {
    if (t.kind === 'user') out.push({ kind: 'user', text: r(t.text), at: t.at || null, images: (t.images || []).length });
    else if (t.kind === 'assistant') out.push({ kind: 'assistant', text: r(t.text) });
    else if (t.kind === 'steps') out.push({ kind: 'steps', label: r(t.label), count: (t.items || []).length });
    else if (t.kind === 'note') out.push({ kind: 'note', text: r(t.text) });
    else if (t.kind === 'warning') out.push({ kind: 'note', text: r([t.title, t.sub].filter(Boolean).join(': ')) });
    else if (t.kind === 'diff') out.push({ kind: 'note', text: `Changed ${r(t.file)}` });
    else if (t.kind === 'approval') out.push({ kind: 'note', text: `${t.state === 'denied' ? 'Denied' : t.state === 'pending' ? 'Asked' : 'Allowed'}: ${r(t.summary || t.tool)}` });
  }
  return out.slice(-MAX_ITEMS);
}

async function data(x, { changesOf } = {}) {
  const s = store.get(x.sid);
  if (!s) return null;
  x.views = (x.views || 0) + 1;
  x.lastView = Date.now();
  try {
    save();
  } catch {}
  const out = {
    title: secrets.redact(s.title || ''),
    number: s.number,
    repo: s.repo,
    branch: s.worktree ? s.worktree.branch : null,
    model: s.model || null,
    createdAt: s.createdAt,
    status: s.status === 'working' ? 'working' : 'idle',
    cost: Math.round(((s.cost || 0) + Number.EPSILON) * 100) / 100,
    expires: x.exp,
    items: itemsOf(s),
  };
  if (x.includeDiff && changesOf) {
    try {
      const c = await changesOf(s);
      const text = secrets.redact(c.text || '');
      out.diff = { label: c.label, files: (c.files || []).length, text: text.slice(0, MAX_DIFF), truncated: !!c.truncated || text.length > MAX_DIFF };
    } catch (e) {
      out.diff = { error: e.message };
    }
  }
  return out;
}

const HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
// /share/<token> (the page), /share/<token>/data (the chat as JSON).
async function handle(req, res, url, { readPublic, changesOf }) {
  const [, , token, sub] = url.pathname.split('/');
  const x = req.method === 'GET' ? find(token) : null;
  const send = (code, type, body) => {
    res.writeHead(code, { ...HEADERS, 'Content-Type': type, 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
    res.end(body);
  };
  if (!x) {
    if (sub === 'data') return send(404, 'application/json', JSON.stringify({ error: 'This link has expired or was revoked' }));
    return send(404, 'text/html; charset=utf-8', '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Link expired</title><link rel="stylesheet" href="/share.css"><main class="share-gone"><h1>This link has expired</h1><p>Or it was revoked. Ask whoever sent it for a new one.</p></main>');
  }
  if (sub === 'data') {
    const d = await data(x, { changesOf });
    if (!d) return send(404, 'application/json', JSON.stringify({ error: 'This chat no longer exists' }));
    return send(200, 'application/json', JSON.stringify(d));
  }
  if (sub) return send(404, 'text/plain', 'Not found');
  return send(200, 'text/html; charset=utf-8', readPublic('share.html'));
}

module.exports = { create, list, revoke, removed, find, data, handle, itemsOf, EXPIRY, _reset: () => (cache = null) };
