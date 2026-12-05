'use strict';
// Optional password login, for reaching the IDE from another device (a phone, a laptop on
// your network or a VPN). Off until a password is set with IDE_PASSWORD or on the Settings
// page. When on, every page and API call needs a login cookie; the Host check is relaxed
// because the cookie, not the address, proves who is asking.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const COOKIE = 'ide_auth';
const MAX_AGE_S = 30 * 24 * 3600;
const FILE = () => path.join(config.get('dataDir'), 'logins.json');

// scrypt$<salt hex>$<hash hex>
function hash(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(String(password), salt, 32).toString('hex')}`;
}
function check(password, stored) {
  const [kind, salt, h] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !h) return false;
  const got = crypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32);
  const want = Buffer.from(h, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// The password to check against: the saved hash, else IDE_PASSWORD from the environment.
function stored() {
  const saved = config.get('passwordHash');
  if (saved) return { hash: saved };
  if (process.env.IDE_PASSWORD) return { plain: process.env.IDE_PASSWORD };
  return null;
}
function enabled() {
  return !!stored();
}
function verify(password) {
  const s = stored();
  if (!s || typeof password !== 'string' || !password) return false;
  if (s.hash) return check(password, s.hash);
  const a = crypto.createHash('sha256').update(password).digest();
  const b = crypto.createHash('sha256').update(s.plain).digest();
  return crypto.timingSafeEqual(a, b);
}

// Logged-in browsers, keyed by a hash of their token so the file holds nothing reusable.
let logins = null;
function load() {
  if (logins) return logins;
  try {
    logins = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  } catch {
    logins = {};
  }
  return logins;
}
function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.writeFileSync(FILE(), JSON.stringify(logins), { mode: 0o600 });
  } catch {}
}
const tokenKey = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function newLogin(userAgent, ip) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  load()[tokenKey(token)] = { created: now, seen: now, agent: String(userAgent || '').slice(0, 120), ip: String(ip || '').slice(0, 64) };
  persist();
  return token;
}

// Devices: every login is one. Its id is the start of the token's hash, which cannot be turned
// back into the token. The label is read from the user agent.
const deviceId = (key) => key.slice(0, 12);
function labelOf(agent) {
  const a = String(agent || '');
  const os = /Windows/.test(a) ? 'Windows' : /Android/.test(a) ? 'Android' : /iPhone|iPad|iOS/.test(a) ? 'iOS' : /Mac OS X|Macintosh/.test(a) ? 'macOS' : /CrOS/.test(a) ? 'ChromeOS' : /Linux|X11/.test(a) ? 'Linux' : '';
  const br = /Edg\//.test(a) ? 'Edge' : /OPR\/|Opera/.test(a) ? 'Opera' : /Firefox\//.test(a) ? 'Firefox' : /Chrome\/|CriOS/.test(a) ? 'Chrome' : /Safari\//.test(a) ? 'Safari' : /curl\//.test(a) ? 'curl' : '';
  return [br, os && (br ? `on ${os}` : os)].filter(Boolean).join(' ') || 'Unknown device';
}
function devices(req) {
  const me = req ? keyOf(req) : null;
  const now = Date.now();
  return Object.entries(load())
    .filter(([, r]) => now - r.created <= MAX_AGE_S * 1000)
    .map(([k, r]) => ({ id: deviceId(k), label: labelOf(r.agent), firstSeen: r.created, lastSeen: r.seen, address: r.ip || '', current: k === me }))
    .sort((a, b) => b.lastSeen - a.lastSeen);
}
// Sign one device out. Returns { current } (whether it was the caller's own), or null if unknown.
function revokeDevice(id, req) {
  const me = req ? keyOf(req) : null;
  const key = Object.keys(load()).find((k) => deviceId(k) === String(id || ''));
  if (!key) return null;
  delete logins[key];
  persist();
  return { current: key === me };
}

// Addresses that have logged in before, so a login from a new one can raise an alert. Only
// addresses are kept (no tokens). The first login ever has nothing to compare with.
const ADDR_FILE = () => path.join(config.get('dataDir'), 'login-addresses.json');
function noteAddress(ip, label) {
  ip = String(ip || '');
  if (!ip) return false;
  let known = null;
  try {
    known = JSON.parse(fs.readFileSync(ADDR_FILE(), 'utf8'));
  } catch {}
  const fresh = Array.isArray(known) && known.length > 0 && !known.includes(ip);
  if (!Array.isArray(known) || !known.includes(ip)) {
    try {
      fs.mkdirSync(path.dirname(ADDR_FILE()), { recursive: true });
      fs.writeFileSync(ADDR_FILE(), JSON.stringify([...(Array.isArray(known) ? known : []), ip].slice(-200)), { mode: 0o600 });
    } catch {}
  }
  if (fresh) {
    try {
      require('./alerts').notify({ key: `new-address:${ip}`, kind: 'security', problem: true, title: 'Login from a new address', text: `${label || 'A device'} logged in to AI IDE from ${ip}, which has not logged in before. If that was not you, revoke it in Settings, Server.` });
    } catch {}
  }
  return fresh;
}
function cookieValue(req) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null; // a malformed cookie is simply not a login
  }
}
function isLoggedIn(req, ip) {
  const t = cookieValue(req);
  if (!t) return false;
  const rec = load()[tokenKey(t)];
  if (!rec || Date.now() - rec.created > MAX_AGE_S * 1000) return false;
  if (Date.now() - rec.seen > 3600e3) {
    rec.seen = Date.now();
    if (ip) rec.ip = String(ip).slice(0, 64);
    persist();
  }
  return true;
}
// Key of the login a request carries, so long-lived streams can be closed when it ends.
function keyOf(req) {
  const t = cookieValue(req);
  return t ? tokenKey(t) : null;
}
function validKey(key) {
  const rec = key && load()[key];
  return !!rec && Date.now() - rec.created <= MAX_AGE_S * 1000;
}

function logout(req) {
  const t = cookieValue(req);
  if (t && load()[tokenKey(t)]) {
    delete logins[tokenKey(t)];
    persist();
  }
}
// After a password change every other browser has to log in again.
function logoutAll() {
  logins = {};
  persist();
}
function setCookie(res, token, secure) {
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE_S}${secure ? '; Secure' : ''}`);
}
function clearCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

// Slow down password guessing without letting a stranger lock you out: one attempt at a
// time per address (and four at a time overall), each answered after a delay that grows
// with recent failures from that address, up to 5 seconds.
const fails = new Map(); // ip -> failure times in the last 15 minutes
const inflight = new Set();
let inflightAll = 0;
function recent(ip) {
  const now = Date.now();
  const list = (fails.get(ip) || []).filter((t) => now - t < 15 * 60e3);
  if (list.length) fails.set(ip, list);
  else fails.delete(ip);
  return list.length;
}
// Claim the attempt synchronously; returns false if one is already running for this address.
function begin(ip) {
  if (inflight.has(ip) || inflightAll >= 4) return false;
  inflight.add(ip);
  inflightAll++;
  return true;
}
function end(ip) {
  if (inflight.delete(ip)) inflightAll--;
}
function delayFor(ip) {
  const n = recent(ip);
  return n < 3 ? 300 : Math.min(5000, 300 * 2 ** (n - 2));
}
function failed(ip) {
  fails.set(ip, [...(fails.get(ip) || []), Date.now()]);
}
function succeeded(ip) {
  fails.delete(ip);
}

module.exports = { hash, check, enabled, verify, newLogin, isLoggedIn, keyOf, validKey, devices, revokeDevice, noteAddress, labelOf, logout, logoutAll, setCookie, clearCookie, begin, end, delayFor, failed, succeeded, COOKIE, _reset: () => (logins = null) };
