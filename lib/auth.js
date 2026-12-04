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

function newLogin(userAgent) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  load()[tokenKey(token)] = { created: now, seen: now, agent: String(userAgent || '').slice(0, 120) };
  persist();
  return token;
}
function cookieValue(req) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
function isLoggedIn(req) {
  const t = cookieValue(req);
  if (!t) return false;
  const rec = load()[tokenKey(t)];
  if (!rec || Date.now() - rec.created > MAX_AGE_S * 1000) return false;
  if (Date.now() - rec.seen > 3600e3) {
    rec.seen = Date.now();
    persist();
  }
  return true;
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

// Slow down password guessing: 10 failures per address per 15 minutes.
const fails = new Map();
function throttled(ip) {
  const now = Date.now();
  const list = (fails.get(ip) || []).filter((t) => now - t < 15 * 60e3);
  fails.set(ip, list);
  return list.length >= 10;
}
function failed(ip) {
  fails.set(ip, [...(fails.get(ip) || []), Date.now()]);
}

module.exports = { hash, check, enabled, verify, newLogin, isLoggedIn, logout, logoutAll, setCookie, clearCookie, throttled, failed, COOKIE, _reset: () => (logins = null) };
