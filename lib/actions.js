'use strict';
// One-time action links: answer an approval from an alert on your phone, without logging in.
//
// Each link holds a random 192-bit token that does exactly one thing (allow or deny one
// approval in one chat) and works once. Tokens live in memory only: an approval does not
// outlive the turn that asked for it, and a restart ends that turn anyway. Only a hash of
// each token is kept, so a heap dump holds nothing reusable.
//
// GET /act/<token> shows what the link would do, with a button; only POST does it. Chat apps
// open links to build previews, so a GET must never approve anything. ntfy's and the push
// notification's buttons send the POST directly.

const crypto = require('crypto');
const P = require('./parse');
const secrets = require('./secrets');

const TTL_MS = 6 * 3600e3;
const tokens = new Map(); // sha256(token) → { sid, aid, decision, exp, summary, chat }
const hashOf = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

// Commands nobody should allow from a lock screen: the alert offers Deny and Open only.
const DANGER = /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bgit\s+push\b[^\n]*(--force|-f\b)|\bgit\s+reset\s+--hard|\bgit\s+clean\s+-[a-z]*f|\bsudo\b|\bmkfs|\bdd\s+if=|\bchmod\s+-R\s+777|(curl|wget)[^|\n]*\|\s*(ba|z)?sh\b|\bdrop\s+(table|database)\b|>\s*\/dev\/(sd|nvme)|\bshutdown\b|\breboot\b/i;
const dangerous = (card) => DANGER.test(JSON.stringify((card && card.detail) || ''));

function sweep(now = Date.now()) {
  for (const [k, v] of tokens) if (v.exp <= now) tokens.delete(k);
}

// Links for one approval card: { allow, deny } tokens (allow is null for a dangerous command).
function mint(s, card) {
  sweep();
  const make = (decision) => {
    const t = crypto.randomBytes(24).toString('base64url');
    tokens.set(hashOf(t), { sid: s.id, aid: card.id, decision, exp: Date.now() + TTL_MS, summary: secrets.redact(P.short(card.summary || card.tool || 'a request', 160)), chat: `${String(s.number).padStart(4, '0')} ${secrets.redact(P.short(s.title || '', 60))}` });
    return t;
  };
  if (tokens.size > 5000) tokens.delete(tokens.keys().next().value);
  return { allow: dangerous(card) ? null : make('allow'), deny: make('deny') };
}

function peek(token) {
  sweep();
  return tokens.get(hashOf(token)) || null;
}

// Do what a token says, once. answer(sid, aid, decision) throws if the approval is gone.
// Using either of an approval's links spends both.
function use(token, answer) {
  const rec = peek(token);
  if (!rec) throw Object.assign(new Error('This link has expired or was already used'), { status: 410 });
  for (const [k, v] of tokens) if (v.sid === rec.sid && v.aid === rec.aid) tokens.delete(k);
  answer(rec.sid, rec.aid, rec.decision);
  return rec;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function page(title, body) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#121316;color:#e8e8ea;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:26rem;padding:1.5rem}h1{font-size:1.2rem}code{background:#24262b;padding:.1rem .3rem;border-radius:4px}button{font:inherit;padding:.6rem 1.2rem;border-radius:8px;border:0;cursor:pointer;margin-top:1rem}.allow{background:#3d8b5a;color:#fff}.deny{background:#a44;color:#fff}.muted{color:#9a9ca3}</style></head><body><main>${body}</main></body></html>`;
}

// The HTTP side: GET shows, POST does. Returns true when it answered.
function handle(req, res, url, answer) {
  const m = /^\/act\/([A-Za-z0-9_-]{20,64})$/.exec(url.pathname);
  if (!m) return false;
  const send = (code, html) => {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" });
    res.end(html);
  };
  const token = m[1];
  if (req.method === 'GET' || req.method === 'HEAD') {
    const rec = peek(token);
    if (!rec) return send(410, page('Link expired', '<h1>This link has expired or was already used.</h1><p class="muted">Open the IDE to see the chat.</p>')), true;
    const allow = rec.decision === 'allow';
    return send(200, page(allow ? 'Allow?' : 'Deny?', `<h1>${allow ? 'Allow' : 'Deny'} this request?</h1><p>Chat ${esc(rec.chat)} wants to:</p><p><code>${esc(rec.summary)}</code></p><form method="post"><button class="${allow ? 'allow' : 'deny'}">${allow ? 'Allow' : 'Deny'}</button></form><p class="muted">The link works once.</p>`)), true;
  }
  if (req.method !== 'POST') return send(405, page('Not allowed', '<h1>Use the button on the page.</h1>')), true;
  req.resume(); // the body (if any) means nothing
  try {
    const rec = use(token, answer);
    send(200, page('Done', `<h1>${rec.decision === 'allow' ? 'Allowed' : 'Denied'}.</h1><p class="muted">Chat ${esc(rec.chat)}: ${esc(rec.summary)}</p>`));
  } catch (e) {
    send(e.status || 409, page('Not done', `<h1>Not done</h1><p>${esc(e.message)}</p>`));
  }
  return true;
}

module.exports = { mint, peek, use, handle, dangerous, DANGER, TTL_MS, _reset: () => tokens.clear() };
